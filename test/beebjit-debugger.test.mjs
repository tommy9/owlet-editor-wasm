import assert from "node:assert/strict";
import {test} from "node:test";
import {createEmulator} from "../public/beebjit/emulator.mjs";
import {createTokeniser} from "jsbeeb/basic";
import {BasicWatch} from "../src/basic-watch.js";
import {inspectionMachine} from "../src/beebjit-inspection.js";
import {basicProgram, Optimizations} from "../src/beebjit-session.mjs";
import {tokeniseBasicII} from "../src/tokenise-basic-ii.js";
import {readVduState, describeVduState} from "../src/vdu-overlay.js";

test("sample live BASIC variables, line, keyboard wait, reported error and VDU state on WASM JIT", async () => {
    const master = await createTokeniser();
    for (const profile of ["B-no-GXR", "B", "Master"]) {
        const m = await createEmulator({profile, backend: "wasmjit", optimizations: Optimizations});
        try {
            const watch = new BasicWatch();
            const facade = inspectionMachine(m);
            const tokenize = profile === "Master" ? master.tokenise : tokeniseBasicII;
            const run = async source => {
                watch.untrack();
                await m.runBasic(basicProgram(tokenize(source), profile), {start: false});
            };
            await run(
                '10 MODE 4:MOVE 400,500\n20 A%=42:foo=123:msg$="hi":PROCp\n30 REPEAT UNTIL GET=65\n40 END\n50 DEF PROCp\n60 ENDPROC',
            );
            let state;
            for (let n = 0; n < 10; n++) {
                await m.runCycles(100000);
                const before = {cycles: m.cycles, reg: m.registers()};
                state = watch.read(facade);
                assert.deepEqual({cycles: m.cycles, reg: m.registers()}, before);
                if (state.wait?.kind === "keyboard") break;
            }
            assert.equal(state.line.number, 30, profile);
            assert.equal(state.wait?.kind, "keyboard", profile);
            assert.deepEqual(state.residents, [{name: "A%", value: "42"}]);
            assert.deepEqual(state.variables, [
                {name: "foo", value: "123"},
                {name: "msg$", value: '"hi"'},
            ]);
            assert.deepEqual(state.routines, ["PROCp"]);
            const vdu = readVduState(facade.memory.peek);
            assert.equal(vdu.mode, 4);
            assert.equal(describeVduState(vdu).graphicsCursor, "400,500");
            await run("10 A%=7\n20 PRINT 1/0\n30 END");
            await m.runCycles(500000);
            state = watch.read(facade);
            assert.equal(state.error.line.number, 20);
            assert.match(state.error.message, /Division by zero/i);
            assert.equal(state.error.line.offset, null);
            assert.equal(state.residents.find(x => x.name === "A%").value, "7");
            await run("10 END");
            await m.runCycles(500000);
            state = watch.read(facade);
            assert.equal(state.error, null);
            assert.equal(state.line, null);
            watch.untrack();
        } finally {
            await m.dispose();
        }
    }
});
