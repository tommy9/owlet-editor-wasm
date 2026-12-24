// UI-independent Owlet-to-BeebJIT adapter. All guest execution goes through
// the shared WASM API; tokenisation happens in Owlet before this boundary.
export const Optimizations = ["regions", "bridge", "prefix", "rom-epoch"];

export function profileFor(machine, gxr) {
    if (machine === "Master") return "Master";
    if (machine === "B") return gxr ? "B" : "B-no-GXR";
    throw new Error(`Unsupported machine: ${machine}`);
}

export function basicProgram(tokenised, profile) {
    if (typeof tokenised !== "string")
        throw new TypeError("Expected tokenised BASIC binary string");
    const bytes = new Uint8Array(tokenised.length);
    for (let i = 0; i < bytes.length; i++) {
        const value = tokenised.charCodeAt(i);
        if (value > 255) throw new Error("Tokenised BASIC contains non-byte characters");
        bytes[i] = value;
    }
    return {bytes, dialect: profile === "Master" ? "IV" : "II"};
}

export class BeebjitSession {
    constructor(
        createMachine,
        {onMachine = () => {}, onBusy = () => {}, onProgramStart = () => {}} = {},
    ) {
        this.createMachine = createMachine;
        this.onMachine = onMachine;
        this.onBusy = onBusy;
        this.onProgramStart = onProgramStart;
        this.profile = "B-no-GXR";
        this.pace = "realtime";
        this.machine = null;
        this.basicPage = null;
        this.tail = Promise.resolve();
        this.pending = null;
        this.closed = false;
    }

    select(machine, gxr) {
        const profile = profileFor(machine, gxr);
        if (profile === this.profile) return false;
        this.profile = profile;
        this.pending?.abort();
        return true;
    }

    // Latest Run/configuration wins; serialise C/JS ownership transitions.
    // Stale creates are disposed and a cancelled BASIC install cannot start.
    request(action) {
        if (this.closed) return Promise.reject(new Error("Emulator disposed"));
        this.pending?.abort();
        const controller = new AbortController();
        this.pending = controller;
        const {signal} = controller;
        const profile = this.profile;
        this.onBusy(true);
        const task = this.tail.then(async () => {
            try {
                if (signal.aborted) return false;
                return await action(profile, signal);
            } catch (error) {
                if (signal.aborted || error.code === "ABORTED") return false;
                throw error;
            } finally {
                if (this.pending === controller) {
                    this.pending = null;
                    this.onBusy(false);
                }
            }
        });
        this.tail = task.catch(() => {});
        return task;
    }

    async ensure(profile, signal, romLayout = "standard") {
        if (
            this.machine?.profile === profile &&
            (this.machine.romLayout ?? "standard") === romLayout &&
            this.machine.state !== "faulted"
        )
            return this.machine;
        const old = this.machine;
        const next = await this.createMachine({
            profile,
            romLayout,
            backend: "wasmjit",
            optimizations: Optimizations,
            pace: this.pace,
            signal,
        });
        if (signal.aborted) {
            await next.dispose();
            return null;
        }
        this.machine = next;
        this.basicPage = null;
        try {
            this.onMachine(next, old);
        } finally {
            await old?.dispose();
        }
        return next;
    }

    initialise() {
        return this.request(async (profile, signal) => {
            const layout = this.machine?.profile === profile ? this.machine.romLayout : "standard";
            const machine = await this.ensure(profile, signal, layout);
            if (!machine || signal.aborted) return false;
            if (!machine.cycles) this.basicPage = (await machine.bootBasic({signal})).page;
            return !signal.aborted;
        });
    }

    runProgram(tokenised) {
        const program = basicProgram(tokenised, this.profile);
        return this.request(async (profile, signal) => {
            if (this.machine && this.machine.state !== "faulted") await this.machine.pause();
            if (signal.aborted) return false;
            const machine = await this.ensure(profile, signal);
            if (!machine || signal.aborted) return false;
            this.basicPage = (await machine.runBasic(program, {start: false, signal})).page;
            if (signal.aborted) return false;
            this.onProgramStart(machine);
            await machine.start();
            if (signal.aborted) {
                await machine.pause();
                return false;
            }
            return true;
        });
    }

    restoreSnapshot(state, info) {
        return this.request(async (profile, signal) => {
            if (profile !== info.profile) throw new Error("Snapshot machine selection changed");
            if (this.machine && this.machine.state !== "faulted") await this.machine.pause();
            if (signal.aborted) return false;
            const machine = await this.ensure(profile, signal, info.romLayout);
            if (!machine || signal.aborted) return false;
            this.basicPage = null;
            const result = await machine.restoreLegacySnapshot(state, {start: false, signal});
            if (signal.aborted) return false;
            this.basicPage = result.page;
            this.onProgramStart(machine);
            await machine.start();
            if (signal.aborted) {
                await machine.pause();
                return false;
            }
            return true;
        });
    }

    // Pause cancels in-flight Run; resume cannot interrupt an active boot.
    pause() {
        return this.request(async () => {
            if (this.machine && this.machine.state !== "faulted") await this.machine.pause();
            return true;
        });
    }

    start() {
        if (this.pending) return this.tail;
        return this.request(async (profile, signal) => {
            const layout = this.machine?.profile === profile ? this.machine.romLayout : "standard";
            const machine = await this.ensure(profile, signal, layout);
            if (!machine || signal.aborted) return false;
            if (!machine.cycles) this.basicPage = (await machine.bootBasic({signal})).page;
            if (signal.aborted) return false;
            await machine.start();
            if (signal.aborted) {
                await machine.pause();
                return false;
            }
            return true;
        });
    }

    async setPace(pace) {
        if (!["realtime", "fast", "turbo-accurate"].includes(pace))
            throw new Error("Invalid speed");
        this.pace = pace;
        // Pace changes must not cancel a Run. A pending create reads the
        // desired pace before starting, or this call applies it afterwards.
        const task = this.tail.then(async () => {
            if (this.machine && this.machine.state !== "faulted")
                await this.machine.setPace(this.pace);
        });
        this.tail = task.catch(() => {});
        return task;
    }

    async dispose() {
        if (this.closed) return this.tail;
        this.closed = true;
        this.pending?.abort();
        const task = this.tail.then(async () => {
            const old = this.machine;
            this.machine = null;
            try {
                this.onMachine(null, old);
            } finally {
                await old?.dispose();
            }
        });
        this.tail = task.catch(() => {});
        return task;
    }
}
