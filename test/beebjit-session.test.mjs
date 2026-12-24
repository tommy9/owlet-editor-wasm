import assert from "node:assert/strict";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {BeebjitSession, basicProgram, profileFor} from "../src/beebjit-session.mjs";
import {createEmulator} from "../public/beebjit/emulator.mjs";
import {createTokeniser} from "jsbeeb/basic";
import {tokeniseBasicII} from "../src/tokenise-basic-ii.js";
import {sourceDiscImage} from "../src/disc-export.js";
import {sourceTapeImage} from "../src/tape-export.js";

function binaryLine(number, text) {
    return String.fromCharCode(13, number >> 8, number & 255, text.length + 4) + text;
}
function program(value) {
    return binaryLine(10, `?&3000=${value}`) + binaryLine(20, '\xf1"OWLET WASM"') + "\r\xff";
}
test("Owlet binary representation is copied without UTF-8 conversion", () => {
    assert.deepEqual(basicProgram("\r\x80\xfe\xff", "Master"), {
        bytes: Uint8Array.of(13, 128, 254, 255),
        dialect: "IV",
    });
    assert.deepEqual(basicProgram("\r\xff", "B-no-GXR"), {
        bytes: Uint8Array.of(13, 255),
        dialect: "II",
    });
    assert.throws(() => basicProgram("\u0100", "B"), /non-byte/);
    assert.equal(profileFor("B", true), "B");
    assert.equal(profileFor("B", false), "B-no-GXR");
    assert.equal(profileFor("Master", true), "Master");
});
test("actual local WASM JIT executes and re-runs across all Owlet models", async () => {
    const retired = [],
        started = [],
        busy = [];
    const master = await createTokeniser();
    const session = new BeebjitSession(createEmulator, {
        onMachine(next, old) {
            if (old) retired.push(old);
        },
        onProgramStart(m) {
            started.push(m.profile);
            assert.equal(m.state, "paused");
        },
        onBusy(b) {
            busy.push(b);
        },
    });
    try {
        for (const [machine, gxr, profile, page] of [
            ["B", false, "B-no-GXR", 0x1900],
            ["B", true, "B", 0x1c00],
            ["Master", true, "Master", 0xe00],
        ]) {
            session.select(machine, gxr);
            assert(await session.initialise());
            assert.equal(session.basicPage, page);
            const m = session.machine;
            assert.equal(m.backend, "wasmjit");
            assert.equal(m.profile, profile);
            for (const value of [42, 77]) {
                const tokenised =
                    profile === "Master"
                        ? master.tokenise(`?&3000=${value}\nPRINT "OWLET WASM"`)
                        : tokeniseBasicII(`?&3000=${value}\nPRINT "OWLET WASM"`);
                assert(await session.runProgram(tokenised));
                assert.equal(session.machine, m, "Run must reuse current machine");
                await session.pause();
                await m.runCycles(300000);
                assert.equal(m.peek(0x3000), value);
                assert(Buffer.from(m.readMemory(0x7c00, 1024)).includes("OWLET WASM"));
                const cycles = m.cycles;
                await delay(25);
                assert.equal(m.cycles, cycles);
                await session.start();
                await delay(50);
                await session.pause();
                assert(m.cycles > cycles);
            }
            await session.setPace("fast");
            assert.equal(m.pace, "fast");
            await session.setPace("realtime");
        }
        assert.deepEqual(started, ["B-no-GXR", "B-no-GXR", "B", "B", "Master", "Master"]);
        assert(retired.every(m => m.state === "disposed"));
        assert.equal(busy.at(-1), false);
    } finally {
        await session.dispose();
    }
});
test("latest real Run/profile wins, invalid data does not silently fall back", async () => {
    const starts = [];
    const session = new BeebjitSession(createEmulator, {
        onProgramStart: m => starts.push(m.profile),
    });
    try {
        const first = session.runProgram(program(11));
        session.select("Master", true);
        const second = session.runProgram(program(22));
        const third = session.runProgram(program(33));
        assert.equal(await first, false);
        assert.equal(await second, false);
        assert.equal(await third, true);
        assert.deepEqual(starts, ["Master"]);
        await session.pause();
        await session.machine.runCycles(300000);
        assert.equal(session.machine.peek(0x3000), 33);
        await assert.rejects(
            session.runProgram("bad tokenised records"),
            e => e.code === "INVALID_PROGRAM",
        );
        assert.equal(session.machine.profile, "Master");
        assert.equal(await session.runProgram(program(44)), true);
    } finally {
        await session.dispose();
    }
});
test("stale async create disposed, in-flight install cancellation and pace do not race", async () => {
    const created = [],
        started = [];
    let releaseCreate, enteredCreate;
    const createGate = new Promise(r => (releaseCreate = r));
    const creating = new Promise(r => (enteredCreate = r));
    let releaseInstall, enteredInstall;
    const installGate = new Promise(r => (releaseInstall = r));
    const installing = new Promise(r => (enteredInstall = r));
    let delayedInstall = true;
    const factory = async options => {
        const m = {
            profile: options.profile,
            pace: options.pace,
            state: "paused",
            cycles: 0,
            async bootBasic() {
                return {page: 0x1900};
            },
            async runBasic(data, {signal}) {
                if (delayedInstall) {
                    delayedInstall = false;
                    enteredInstall();
                    await installGate;
                }
                if (signal.aborted) throw Object.assign(new Error("cancelled"), {code: "ABORTED"});
                this.data = data;
                return {page: 0xe00};
            },
            async start() {
                this.state = "running";
                started.push(this.profile);
            },
            async pause() {
                this.state = "paused";
            },
            async setPace(p) {
                this.pace = p;
            },
            async dispose() {
                this.state = "disposed";
            },
        };
        created.push(m);
        if (created.length === 1) {
            enteredCreate();
            await createGate;
        }
        return m;
    };
    const session = new BeebjitSession(factory);
    try {
        const first = session.runProgram(program(1));
        await creating;
        session.select("Master", true);
        const next = session.runProgram(program(2));
        releaseCreate();
        await installing;
        const final = session.runProgram(program(3));
        const pace = session.setPace("fast");
        releaseInstall();
        assert.equal(await first, false);
        assert.equal(await next, false);
        assert.equal(await final, true);
        await pace;
        assert.equal(created[0].state, "disposed");
        assert.deepEqual(started, ["Master"]);
        assert.equal(session.machine.pace, "fast");
        assert.deepEqual(session.machine.data, basicProgram(program(3), "Master"));
    } finally {
        releaseCreate();
        releaseInstall();
        await session.dispose();
    }
});
test("pause cancels an in-flight BASIC boot/install before it starts", async () => {
    let entered, release;
    const gate = new Promise(r => (release = r));
    const installing = new Promise(r => (entered = r));
    let started = 0;
    const m = {
        profile: "B-no-GXR",
        state: "paused",
        cycles: 0,
        async runBasic() {
            entered();
            await gate;
            return {page: 0x1900};
        },
        async pause() {
            this.state = "paused";
        },
        async start() {
            started++;
            this.state = "running";
        },
        async dispose() {
            this.state = "disposed";
        },
    };
    const session = new BeebjitSession(async () => m);
    try {
        const run = session.runProgram(program(1));
        await installing;
        const pause = session.pause();
        release();
        assert.equal(await run, false);
        assert(await pause);
        assert.equal(started, 0);
        assert.equal(m.state, "paused");
    } finally {
        release();
        await session.dispose();
    }
});

test("source-only Owlet SSD exported from tokenised BASIC actually autoboots", async () => {
    const m = await createEmulator({profile: "B-no-GXR", backend: "wasmjit"});
    try {
        const {page} = await m.bootBasic();
        const source = tokeniseBasicII('?&3000=99\nPRINT "OWLET SSD"');
        const disc = sourceDiscImage(source, page, false);
        assert.equal(disc.length, 204800);
        const tape = sourceTapeImage(source, page, false);
        assert(tape.length > source.length);
        await m.mountDisc(0, disc);
        await m.reset({autoboot: true});
        await m.runCycles(7000000);
        assert.equal(m.peek(0x3000), 99);
        assert(Buffer.from(m.readMemory(0x7c00, 1024)).includes("OWLET SSD"));
    } finally {
        await m.dispose();
    }
});

test("user ENVELOPE/SOUND program produces PCM at Normal speed, not Fast", async () => {
    const session = new BeebjitSession(createEmulator);
    const source = tokeniseBasicII(
        "10 ENVELOPE 2,1,2,-2,2,10,20,10,1,0,0,-1,100,100\n20 SOUND 1,2,100,100",
    );
    try {
        await session.initialise();
        const chunks = [];
        const off = session.machine.onAudio(chunk => chunks.push(chunk));
        await session.setPace("fast");
        await session.runProgram(source);
        await delay(150);
        await session.pause();
        assert.equal(chunks.length, 0, "Fast intentionally does not capture PCM");
        await session.setPace("realtime");
        await session.runProgram(source);
        await delay(750);
        await session.pause();
        assert(chunks.length > 3, "Normal emits audio chunks");
        const samples = chunks.flatMap(chunk => Array.from(chunk.samples));
        const peak = Math.max(...samples.map(Math.abs));
        assert(peak > 200, "The exact ENVELOPE/SOUND program generates non-silent samples");
        assert(new Set(samples).size > 20, "The sound waveform varies over time");
        console.log(`User SOUND: ${samples.length} PCM samples, peak ${peak}`);
        off();
    } finally {
        await session.dispose();
    }
});
