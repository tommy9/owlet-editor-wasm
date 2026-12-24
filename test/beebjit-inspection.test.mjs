import assert from "node:assert/strict";
import {test} from "node:test";
import {createEmulator} from "../public/beebjit/emulator.mjs";
import {createTokeniser} from "jsbeeb/basic";
import {tokeniseBasicII} from "../src/tokenise-basic-ii.js";
import {basicProgram, Optimizations} from "../src/beebjit-session.mjs";
import {inspectionMachine} from "../src/beebjit-inspection.js";
import {discImage, screenDump} from "../src/disc-export.js";

const modes = [0x5000, 0x5000, 0x5000, 0x4000, 0x2800, 0x2800, 0x2000, 0x400];
const bytes = (m, code) => basicProgram(code, m.profile);
function catalog(image, wanted) {
    for (let i = 8; i <= image[0x105]; i += 8) {
        if (
            Buffer.from(image.slice(i, i + 7))
                .toString()
                .trim() !== wanted
        )
            continue;
        const p = 0x100 + i,
            extra = image[p + 6];
        const len = image[p + 4] | (image[p + 5] << 8) | (((extra >> 4) & 3) << 16);
        const start = (image[p + 7] | ((extra & 3) << 8)) * 256;
        return {load: image[p] | (image[p + 1] << 8), bytes: image.slice(start, start + len)};
    }
    throw Error("Missing " + wanted);
}
test("safe observational views and native SCREEN capture: all profiles, all modes, normal and hardware-scrolled", async () => {
    const master = await createTokeniser();
    for (const profile of ["B-no-GXR", "B", "Master"]) {
        for (const backend of ["interp", "wasmjit"]) {
            const m = await createEmulator({
                profile,
                backend,
                optimizations: backend === "wasmjit" ? Optimizations : [],
            });
            try {
                const tokenize = profile === "Master" ? master.tokenise : tokeniseBasicII;
                for (const shadow of profile === "Master" ? [0, 128] : [0]) {
                    for (let mode = 0; mode < 8; mode++) {
                        const size = modes[mode],
                            base = 0x8000 - size;
                        const start = mode === 7 ? 0x2800 : base / 8;
                        for (const scrolled of [false, true]) {
                            const addr =
                                start + (scrolled ? (mode === 7 ? size / 2 : size / 16) : 0);
                            const code = tokenize(
                                `MODE ${mode + shadow}\nPRINT "SCREEN CHECK"\nMOVE 0,0:DRAW 1000,700\n?&FE00=12:?&FE01=${addr >> 8}:?&FE00=13:?&FE01=${addr & 255}\nREPEAT UNTIL FALSE`,
                            );
                            await m.runBasic(bytes(m, code), {start: false});
                            await m.runCycles(500000);
                            const state = m.getVideoState(),
                                snap = m.captureScreen();
                            assert.equal(
                                state.start,
                                addr,
                                `${profile} ${mode} scrolled=${scrolled}`,
                            );
                            assert.equal(state.shadow, !!shadow);
                            assert.equal(snap.base, base);
                            assert.equal(snap.bytes.length, size);
                            const view =
                                profile === "Master"
                                    ? {kind: shadow ? "shadow" : "main"}
                                    : undefined;
                            const expected = m.readMemory(base, size, view);
                            const offset = scrolled ? size / 2 : 0;
                            assert.deepEqual(
                                snap.bytes,
                                Uint8Array.from([
                                    ...expected.slice(offset),
                                    ...expected.slice(0, offset),
                                ]),
                                `${profile} ${backend} mode ${mode + shadow}`,
                            );
                            // Check original Owlet's independent address calculation against the native renderer.
                            const facade = inspectionMachine(m);
                            const reference = screenDump({...facade, captureScreen: undefined});
                            assert.deepEqual(snap.bytes, Uint8Array.from(reference.bytes));
                            const saved = discImage(code, facade),
                                entry = catalog(saved, "SCREEN");
                            assert.equal(entry.load, base);
                            assert.deepEqual(entry.bytes, snap.bytes);
                            assert.equal(catalog(saved, "PROGRAM").load, m.peek(0x18) << 8);
                            const before = {
                                reg: m.registers(),
                                cycles: m.cycles,
                                video: m.getVideoState(),
                            };
                            snap.bytes[0] ^= 255;
                            m.readMemory(0x8000, 0x4000, {kind: "bank", bank: 12});
                            assert.deepEqual(
                                {reg: m.registers(), cycles: m.cycles, video: m.getVideoState()},
                                before,
                            );
                            assert.throws(
                                () => m.readMemory(0xfbff, 2),
                                e => e.code === "UNSUPPORTED",
                            );
                        }
                    }
                }
                console.log(
                    "PASS",
                    profile,
                    backend,
                    "all modes, scrolling, side-effect-free capture, DFS SCREEN",
                );
            } finally {
                await m.dispose();
            }
        }
    }
});

test("Master main/shadow, selected bank RAM, ANDY, underlying bank and live language bank", async () => {
    const tokenize = (await createTokeniser()).tokenise;
    const m = await createEmulator({
        profile: "Master",
        backend: "wasmjit",
        optimizations: Optimizations,
    });
    try {
        const code = tokenize(
            "MODE 129\n?&FE34=1:?&3000=17:?&FE34=5:?&3000=34:?&FE34=1\nP%=&900:[OPT 0:LDA #4:STA &FE30:LDA #&A5:STA &8000:LDA #&84:STA &FE30:LDA #&5A:STA &8000:LDA #&A6:STA &9000:.loop:JMP loop:]\nCALL &900",
        );
        await m.runBasic(bytes(m, code), {start: false});
        await m.runCycles(500000);
        const state = m.getVideoState();
        console.log(
            "Master mapping:",
            state.romsel.toString(16),
            state.acccon.toString(16),
            m.registers(),
        );
        assert.equal(m.peek(0x3000, {kind: "main"}), 17);
        assert.equal(m.peek(0x3000, {kind: "shadow"}), 34);
        assert.equal(m.peek(0x3000), 17);
        assert.equal(m.captureScreen().bytes[0], 34);
        assert.equal(state.romsel, 0x84);
        assert.equal(m.peek(0x8000, {kind: "andy"}), 0x5a);
        assert.equal(m.peek(0x8000, {kind: "bank", bank: 4}), 0xa5);
        assert.equal(m.peek(0x9000, {kind: "bank", bank: 4}), 0xa6);
        assert.equal(m.peek(0x8000), 0x5a);
        const before = m.registers();
        const cycles = m.cycles;
        const facade = inspectionMachine(m);
        assert.equal(facade.memory.bankPagedBy(0x8c), 12);
        assert(facade.memory.banks().some(b => b.bank === 4 && b.holds === "sideways RAM"));
        assert.deepEqual(m.getVideoState(), state);
        assert.deepEqual(m.registers(), before);
        assert.equal(m.cycles, cycles);
    } finally {
        await m.dispose();
    }
});

test("SSD contains reloadable SCREEN and autoboots the current source", async () => {
    const m = await createEmulator({
        profile: "B-no-GXR",
        backend: "wasmjit",
        optimizations: Optimizations,
    });
    const source = tokeniseBasicII('MODE 5\nPRINT "OWLET SCREEN"\n?&2800=99');
    try {
        await m.runBasic(bytes(m, source), {start: false});
        await m.runCycles(500000);
        const shot = m.captureScreen();
        const disc = discImage(source, inspectionMachine(m));
        await m.mountDisc(0, disc);
        await m.reset({autoboot: true});
        await m.runCycles(7000000);
        assert.equal(m.peek(0x2800), 99);
        const loader = tokeniseBasicII('MODE 5\nOSCLI "LOAD SCREEN"\nREPEAT UNTIL FALSE');
        await m.runBasic(bytes(m, loader), {start: false});
        await m.runCycles(7000000);
        assert.deepEqual(m.readMemory(shot.base, shot.bytes.length), shot.bytes);
    } finally {
        await m.dispose();
    }
});
