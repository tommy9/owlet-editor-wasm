import {inspectionMachine} from "./beebjit-inspection.js";
import {BeebjitSession} from "./beebjit-session.mjs";
import {Sound, soundRequested} from "./sound";
import ResizeObserver from "resize-observer-polyfill";

// Owlet hosts the native modular Emscripten package as static files. Vite
// must not transform the dynamic imports or Emscripten's own asset URLs.
const base = new URL(import.meta.env.BASE_URL, window.location.href);
const wasmModules = () =>
    Promise.all([
        import(/* @vite-ignore */ new URL("beebjit/emulator.mjs", base).href),
        import(/* @vite-ignore */ new URL("beebjit/browser.mjs", base).href),
    ]).then(([core, browser]) => ({...core, ...browser}));

// Adapt Owlet's existing Sound UX to one Web Audio context. The reusable
// browser adapter subscribes to PCM only while the sound is heard; it
// never owns/closes our shared context on model changes or BASIC Run.
class MachineAudio {
    constructor(getModules) {
        this.getModules = getModules;
        this.ready = Promise.resolve();
        this.muted = true;
        this.generation = 0;
        this.machine = null;
        this.adapter = null;
        this.attaching = false;
        this.fault = null;
        this.onFault = null;
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        try {
            this.audioContext = AudioContext ? new AudioContext() : null;
            if (this.audioContext && new URLSearchParams(location.search).has("audioDebug")) {
                // Optional diagnostic meter; the audio adapter still schedules
                // the same native AudioBufferSources to the real output device.
                const ctx = this.audioContext;
                this.analyser = ctx.createAnalyser();
                this.analyser.fftSize = 2048;
                this.analyser.connect(ctx.destination);
                this.measuredContext = {
                    get state() {
                        return ctx.state;
                    },
                    get currentTime() {
                        return ctx.currentTime;
                    },
                    destination: this.analyser,
                    createGain: ctx.createGain.bind(ctx),
                    createBuffer: ctx.createBuffer.bind(ctx),
                    createBufferSource: ctx.createBufferSource.bind(ctx),
                };
                this.meter = document.createElement("pre");
                this.meter.setAttribute("role", "status");
                this.meter.style.cssText =
                    "position:fixed;top:10px;right:10px;z-index:10000;background:#151515;color:white;padding:10px;font:13px monospace;pointer-events:none";
                document.body.append(this.meter);
                this.peak = 0;
                this.meterInterval = setInterval(() => {
                    const samples = new Float32Array(this.analyser.fftSize);
                    this.analyser.getFloatTimeDomainData(samples);
                    for (const x of samples) this.peak = Math.max(this.peak, Math.abs(x));
                    this.meter.textContent = `Audio: ${ctx.state} ${ctx.currentTime.toFixed(2)}s\nAdapter: ${this.adapter ? "attached" : "detached"}\nOutput peak: ${this.peak.toFixed(5)}`;
                }, 30);
            }
        } catch (e) {
            this.fault = e.message;
            this.audioContext = null;
        }
    }
    get noAudio() {
        return !this.audioContext;
    }
    get failure() {
        return this.fault;
    }
    tryResume() {
        return this.audioContext?.resume().catch(e => {
            this.fault = e.message;
        });
    }

    invalidate() {
        this.generation++;
        this.attaching = false;
        const adapter = this.adapter;
        this.adapter = null;
        adapter?.flush();
        void adapter?.detach().catch(console.error);
    }
    play(machine) {
        this.invalidate();
        this.machine = machine;
        if (!this.muted) this.connect();
    }
    async connect() {
        if (
            this.adapter ||
            this.attaching ||
            this.muted ||
            !this.machine ||
            this.audioContext?.state !== "running"
        )
            return;
        const generation = this.generation;
        this.attaching = true;
        const machine = this.machine;
        try {
            const {attachAudio} = await this.getModules();
            if (generation !== this.generation) return;
            const adapter = await attachAudio(machine, {
                context: this.measuredContext || this.audioContext,
                resume: false,
            });
            if (generation !== this.generation) await adapter.detach();
            else this.adapter = adapter;
        } catch (e) {
            if (generation === this.generation) {
                this.fault = e.message;
                this.onFault?.();
            }
        } finally {
            if (generation === this.generation) this.attaching = false;
        }
    }
    mute() {
        if (this.muted) return;
        this.muted = true;
        this.invalidate();
    }
    unmute() {
        this.muted = false;
        void this.connect();
    }
    dispose() {
        this.invalidate();
        this.machine = null;
        clearInterval(this.meterInterval);
        this.meter?.remove();
        this.analyser?.disconnect();
        void this.audioContext?.close().catch(() => {});
    }
}

/** BeebJIT-powered Owlet screen/lifecycle. No jsbeeb machine is created. */
export class BeebjitEmulator {
    constructor(root) {
        this.root = root;
        this.root.addClass("wasm-emulator");
        this.localWasm = true;
        this.machine = "B";
        this.useGxr = false;
        this.model = {isMaster: false, cyclesPerSecond: 2000000};
        this.running = false;
        this.ready = false;
        this.rebuilding = false;
        this.cyclesBefore = 0;
        this.error = null;
        this.partialSnapshot = false;
        this.beeb = null;
        this.modules = null;
        this.emuStatus = document.getElementById("emu_status");
        this.emuStatus.setAttribute("role", "status");
        this.session = new BeebjitSession(
            async options => {
                const {createEmulator} = await this.loadModules();
                return createEmulator(options);
            },
            {
                onMachine: (next, old) => this.replaceMachine(next, old),
                onBusy: busy => {
                    this.rebuilding = busy;
                    this.timer();
                },
                onProgramStart: () => {
                    this.cyclesBefore = 0;
                    this.partialSnapshot = false;
                    this.machineAudio.peak = 0;
                    this.onProgramStart?.();
                },
            },
        );
        this.machineAudio = new MachineAudio(() => this.loadModules());
        this.sound = new Sound(this.machineAudio);
        this.machineAudio.onFault = () => this.sound.audioFailed();
        if (soundRequested(window.location.search)) this.sound.arm();
        this.sound.reconcile();

        this.resize = () => {
            const ratio = 768 / 640;
            const width = Math.max(160, this.root.innerWidth());
            const height = Math.max(128, this.root.innerHeight() - (this.reserved || 0));
            const w = Math.min(width, height * ratio);
            this.root
                .find(".screen")
                .width(w)
                .height(w / ratio);
        };
        this.observer = new ResizeObserver(this.resize);
        this.observer.observe(this.root[0]);
        this.resize();
        this.screen.addEventListener(
            "keydown",
            event => {
                if (event.ctrlKey && event.key === "Home") {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    void this.pause();
                }
            },
            true,
        );
        this.interval = setInterval(() => this.timer(), 250);
        window.theEmulator = this;
        window.addEventListener("pagehide", () => this.dispose(), {once: true});
        window.addEventListener("pageshow", event => {
            if (event.persisted) location.reload();
        });
    }

    async loadModules() {
        if (!this.modulePromise) {
            this.modulePromise = wasmModules()
                .then(modules => (this.modules = modules))
                .catch(error => {
                    this.modulePromise = null;
                    throw error;
                });
        }
        return this.modulePromise;
    }

    // Sample only while Debug is enabled; no native execution callbacks.
    set onFrame(listener) {
        clearInterval(this.debugInterval);
        this.debugInterval = listener ? setInterval(listener, 100) : null;
    }

    reserveBelowScreen(height) {
        if (height === this.reserved) return;
        this.reserved = height;
        this.root.css("padding-bottom", height ? `${height}px` : "");
        this.resize();
    }

    get screen() {
        return this.root.find(".screen")[0];
    }
    get hasGxr() {
        return this.useGxr && !this.model.isMaster;
    }
    get cyclesPerSecond() {
        return 2000000;
    }
    get totalCycles() {
        return this.beeb ? this.cyclesBefore + this.beeb.cycles : 0;
    }
    get basicPage() {
        if (
            this.rebuilding ||
            this.session.machine?.profile !== this.session.profile ||
            this.session.basicPage === null
        )
            throw new Error("Run the program on the selected machine before exporting");
        return this.session.basicPage;
    }

    setMachine(machine, gxr) {
        const changed = this.session.select(machine, gxr);
        this.machine = machine;
        this.useGxr = gxr;
        this.model = {isMaster: machine === "Master", cyclesPerSecond: 2000000};
        return changed;
    }

    replaceMachine(next) {
        this.keyboard?.detach();
        this.display?.detach();
        this.stateOff?.();
        this.errorOff?.();
        this.machineAudio.play(next);
        this.beeb = next;
        this.inspection = next ? inspectionMachine(next) : null;
        this.cyclesBefore = 0;
        this.ready = !!next;
        if (!next) {
            this.showRunning(false);
            return;
        }
        const canvas = this.screen;
        const ctx = canvas.getContext("2d", {alpha: false});
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        this.display = this.modules.attachDisplay(next, canvas);
        this.keyboard = this.modules.attachKeyboard(next, canvas, {layout: "natural"});
        this.stateOff = next.onState(state => {
            if (this.beeb === next) {
                this.showRunning(state === "running");
                this.timer();
            }
        });
        this.errorOff = next.onError(error => this.report(error));
        this.showRunning(next.state === "running");
        this.resize();
    }

    showRunning(running) {
        if (this.running === running) return;
        this.running = running;
        this.sound.setRunning(running);
        this.onRunningChange?.(running);
    }

    timer() {
        if (this.error) {
            this.emuStatus.textContent = this.error;
            this.emuStatus.title = this.error;
        } else if (this.rebuilding) {
            this.emuStatus.textContent = "Preparing BBC BASIC…";
            this.emuStatus.title = "Starting the local BeebJIT WASM machine";
        } else if (this.beeb && ["running", "paused"].includes(this.beeb.state)) {
            this.emuStatus.textContent = `${Math.floor(this.totalCycles / this.cyclesPerSecond)} s`;
            this.emuStatus.title = this.partialSnapshot
                ? "Legacy snapshot restored (partial hardware state; elapsed time since restoration)"
                : "Emulated time (BeebJIT WASM JIT)";
            if (this.partialSnapshot) this.emuStatus.textContent += " · partial restore";
        } else {
            this.emuStatus.textContent = "BeebJIT WASM";
        }
    }
    report(error) {
        this.error = error.message || String(error);
        this.timer();
        console.error("BeebJIT WASM:", error);
    }
    async operation(action, {clearError = true, rethrow = false} = {}) {
        if (clearError) this.error = null;
        try {
            return await action();
        } catch (error) {
            this.report(error);
            if (rethrow) throw error;
            return false;
        } finally {
            this.timer();
        }
    }

    initialise() {
        return this.operation(() => this.session.initialise(), {rethrow: true});
    }
    runProgram(tokenised) {
        return this.operation(() => this.session.runProgram(tokenised));
    }
    async snapshotInfo(state) {
        const {legacySnapshotInfo} = await this.loadModules();
        return legacySnapshotInfo(state);
    }
    restoreSnapshot(state, info) {
        return this.operation(async () => {
            const restored = await this.session.restoreSnapshot(state, info);
            if (restored) {
                this.partialSnapshot = true;
                this.cyclesBefore = -this.beeb.cycles;
            }
            return restored;
        });
    }
    start() {
        return this.operation(() => this.session.start(), {clearError: false});
    }
    pause() {
        return this.operation(() => this.session.pause(), {clearError: false});
    }
    setPace(pace) {
        this.machineAudio.adapter?.flush();
        return this.operation(() => this.session.setPace(pace));
    }

    dispose() {
        clearInterval(this.interval);
        this.onFrame = null;
        this.observer.disconnect();
        this.sound.disable();
        this.machineAudio.dispose();
        void this.session.dispose().catch(console.error);
    }
}
