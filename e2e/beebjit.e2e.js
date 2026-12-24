import {expect, test} from "@playwright/test";
import Snapshot from "../src/snapshot.js";
import {tokeniseBasicII} from "../src/tokenise-basic-ii.js";

// The shared API deliberately rejects reads during exclusive boot/install
// operations. Poll only a settled, running machine rather than racing boot.
async function expectRunningByte(page, address, value) {
    await expect
        .poll(
            () =>
                page.evaluate(address => {
                    const emulator = window.theEmulator;
                    if (!emulator?.beeb || emulator.rebuilding || emulator.beeb.state !== "running")
                        return null;
                    return emulator.beeb.peek(address);
                }, address),
            {timeout: 30000},
        )
        .toBe(value);
}

test("Owlet runs source locally in the shared WASM JIT, including Master BASIC IV", async ({
    page,
    baseURL,
}) => {
    await page.route(
        url => url.origin !== new URL(baseURL).origin,
        route => route.fulfill({status: 204}),
    );
    const state = {v: 1, program: '?&3000=42\nPRINT "OWLET WASM"', gxr: false};
    await page.goto(`/#${encodeURIComponent(JSON.stringify(state))}`);
    await expectRunningByte(page, 0x3000, 42);
    expect(await page.evaluate(() => window.theEmulator.beeb.backend)).toBe("wasmjit");
    await expect(page.locator("#machine")).toHaveValue("B-no-GXR");

    await page.locator("#machine").selectOption("Master");
    await expect.poll(() => page.evaluate(() => window.theEmulator?.beeb?.profile)).toBe("Master");
    await expectRunningByte(page, 0x3000, 42);

    await page.locator("#wasm-pace").selectOption("fast");
    await expect.poll(() => page.evaluate(() => window.theEmulator.beeb.pace)).toBe("fast");
    await page.locator("#screen-button").click();
    await expect.poll(() => page.evaluate(() => window.theEmulator.beeb.state)).toBe("paused");
    await page.locator("#screen-button").click();
    await expect.poll(() => page.evaluate(() => window.theEmulator.beeb.state)).toBe("running");
    await page.getByRole("button", {name: "Run the program"}).click();
    await expectRunningByte(page, 0x3000, 42);

    await page.getByRole("button", {name: "Share your code"}).click();
    await expect(page.locator("#copyText")).toHaveValue(/#.+/);
    await page.getByRole("button", {name: "Cancel"}).click();
    await page.getByRole("button", {name: "Save memory from the emulator"}).click();
    await expect(page.locator("#save")).toBeVisible();
    await expect(page.locator("#saveSummary")).toContainText("byte");
});

test("sound preference is retained but the button reports turbo audio is muted", async ({page}) => {
    await page.goto("/");
    await page.waitForFunction(() => window.theEmulator?.running);
    await page.locator("#wasm-pace").selectOption("fast");
    await page.locator("#sound").click();
    await expect(page.locator("#sound")).toHaveAccessibleName("Sound muted");
    await expect(page.locator("#sound")).toHaveAttribute("title", /Select Normal/);
    await page.locator("#wasm-pace").selectOption("realtime");
    await expect(page.locator("#sound")).toHaveAccessibleName("Sound on");
    await page.locator("#wasm-pace").selectOption("turbo-accurate");
    await expect(page.locator("#sound")).toHaveAccessibleName("Sound muted");
    await page.locator("#sound").click();
    await expect(page.locator("#sound")).toHaveAccessibleName("Sound off");
});

test("WASM Save memory evaluates BASIC names and previews actual bytes without advancing time", async ({
    page,
}) => {
    const state = {
        v: 1,
        gxr: false,
        program: "D%=&2800\n?D%=65:?(D%+1)=66:?(D%+2)=67\nP%=D%+3\nREPEAT UNTIL FALSE",
    };
    await page.goto(`/#${encodeURIComponent(JSON.stringify(state))}`);
    await expectRunningByte(page, 0x2802, 67);
    await page.getByRole("button", {name: "Save memory from the emulator"}).click();
    await expect(page.locator("#save")).toBeVisible();
    await page.locator("#saveStartAddr").fill("D%");
    await page.locator("#saveLen").fill("P%-D%");
    await expect(page.locator("#saveText")).toHaveText("ABC");
    await expect(page.locator("#saveSummary")).toContainText("3 bytes, &2800 to &2802");
    const cycle = await page.evaluate(() => window.theEmulator.beeb.cycles);
    await page.locator("#saveStartAddr").fill("&FE00");
    await page.locator("#saveLen").fill("1");
    await expect(page.locator("#saveCopy")).toBeDisabled();
    expect(await page.evaluate(() => window.theEmulator.beeb.cycles)).toBe(cycle);
    await page.locator("#save").getByRole("button", {name: "Cancel"}).click();
    await expect.poll(() => page.evaluate(() => window.theEmulator.beeb.state)).toBe("running");
});

test("WASM Debug samples BASIC state without changing the JIT or speed", async ({page}) => {
    const state = {
        v: 1,
        gxr: false,
        program: '10 MODE 4:MOVE 400,500\n20 A%=42:msg$="hi"\n30 REPEAT UNTIL GET=65',
    };
    await page.goto(`/#${encodeURIComponent(JSON.stringify(state))}`);
    await expectRunningByte(page, 0x404, 42);
    await page.locator("#wasm-pace").selectOption("fast");
    await expect.poll(() => page.evaluate(() => window.theEmulator.beeb.pace)).toBe("fast");
    await page.locator("#debug").click();
    await expect(page.locator(".debug-status")).toContainText(
        "Waiting for keyboard input at line 30",
    );
    await expect(page.locator(".debug-variables")).toContainText("A%42");
    await expect(page.locator(".debug-variables")).toContainText('msg$"hi"');
    await page.locator("#show-vdu").check();
    await expect(page.locator(".debug-vdu")).toContainText("Graphics cursor 400,500");
    await expect(page.locator("#show-beam")).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.theEmulator.beeb.backend)).toBe("wasmjit");
    await expect.poll(() => page.evaluate(() => window.theEmulator.beeb.pace)).toBe("fast");
    await page.locator("#debug").click();
    await expect(page.locator("#debugger")).toBeHidden();
});

test("legacy snapshot link resumes saved state rather than running the editor source", async ({
    page,
}) => {
    const {MachineSession} = await import("jsbeeb/machine-session");
    const {installBasic} = await import("jsbeeb/basic");
    const reference = new MachineSession("B", {extraRoms: ["gxr.rom"]});
    await reference.initialise();
    await reference.runFor(1000000);
    installBasic(
        tokeniseBasicII("10 A%=42\n20 REPEAT UNTIL GET=65\n30 A%=A%+1\n40 REPEAT UNTIL FALSE"),
        {
            readByte: reference.memory.peek,
            writeByte: (a, b) => reference.memory.write(a, [b]),
        },
    );
    await reference.type("RUN\n");
    await reference.runFor(1000000);
    const {state} = new Snapshot().save(reference);
    const link = {v: 1, mode: 2, state, program: "10 A%=99\n20 REPEAT UNTIL FALSE"};
    await page.goto(`/#${encodeURIComponent(JSON.stringify(link))}`);
    await expect(page.locator("#emu_status")).toContainText("partial restore");
    await expectRunningByte(page, 0x404, 42);
    await expect
        .poll(() => page.evaluate(() => window.theEmulator.beeb.romLayout))
        .toBe("legacy-owlet");
    await page.locator("#screen-button").click();
    await expect.poll(() => page.evaluate(() => window.theEmulator.beeb.state)).toBe("paused");
    await page.locator("#screen-button").click();
    await expect
        .poll(() => page.evaluate(() => window.theEmulator.beeb.romLayout))
        .toBe("legacy-owlet");
    await page.getByRole("button", {name: "Run the program"}).click();
    await expectRunningByte(page, 0x404, 99);
    await expect
        .poll(() => page.evaluate(() => window.theEmulator.beeb.romLayout))
        .toBe("standard");
    await expect(page.locator("#emu_status")).not.toContainText("partial restore");
});
