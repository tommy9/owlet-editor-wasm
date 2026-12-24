// Copy a version-coherent modular package into Vite's static public tree.
// The application uses native ESM imports at runtime; do not bundle or
// rewrite Emscripten's module-relative WASM and ROM URLs.
import {cp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
const source = new URL("../node_modules/beebjit-wasm/", import.meta.url);
const target = new URL("../public/beebjit/", import.meta.url);
const files = [
    "emulator.mjs",
    "emulator.d.ts",
    "emulator.d.mts",
    "browser.mjs",
    "browser.d.ts",
    "browser.d.mts",
    "beebjit.mjs",
    "beebjit.wasm",
    "roms",
    "COPYING",
    "CREDITS",
    "LICENSE",
    "LICENSE.GPL-3.0",
    "LICENSE.miniz",
    "licenses",
    "BUILD-INFO.json",
    "SOURCE.json",
    "ROM-LAYOUT.txt",
    "EMULATOR-API.md",
];
async function main() {
    const metadata = JSON.parse(await readFile(new URL("SOURCE.json", source), "utf8"));
    if (!metadata.romsIncluded)
        throw new Error(
            "Install the pinned ROM-inclusive beebjit-wasm release before building Owlet",
        );

    // Owlet's reference engine and Master ROM tokeniser may still need jsbeeb
    // assets. Seed its existing hash-checked GXR cache from the installed package.
    const expected = "d434f9288b737907c1937cf72e34bed51c1e07e6e31b422ae7922bc3063e4f5e";
    const gxr = await readFile(new URL("roms/gxr.rom", source));
    if (createHash("sha256").update(gxr).digest("hex") !== expected)
        throw new Error("Unexpected GXR ROM hash");
    // Clear the generated directory so older local builds cannot leave stale assets.
    await rm(target, {recursive: true, force: true});
    await mkdir(target, {recursive: true});
    for (const file of files)
        await cp(new URL(file, source), new URL(file, target), {recursive: true});
    const romCache = new URL("../.cache/roms/", import.meta.url);
    await mkdir(romCache, {recursive: true});
    await writeFile(new URL(`gxr-${expected}.rom`, romCache), gxr);
    await cp(new URL("../LICENSE", import.meta.url), new URL("../public/LICENSE", import.meta.url));
    console.log(
        `BeebJIT WASM ${metadata.version} (${metadata.commit.slice(0, 7)}) staged in ${fileURLToPath(target)}`,
    );
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
