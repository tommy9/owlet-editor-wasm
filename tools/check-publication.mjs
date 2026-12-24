// Guard the static deployment's exact emulator package, notices and privacy.
import {readFile, readdir, stat} from "node:fs/promises";
import {createHash} from "node:crypto";

const dist = new URL("../dist/", import.meta.url);
const installed = new URL("../node_modules/beebjit-wasm/", import.meta.url);
const required = [
    "index.html",
    ".nojekyll",
    "LICENSE",
    "beebjit/SOURCE.json",
    "beebjit/BUILD-INFO.json",
    "beebjit/LICENSE.GPL-3.0",
    "beebjit/COPYING",
    "beebjit/CREDITS",
    "beebjit/LICENSE.miniz",
    "beebjit/roms/os12.rom",
    "beebjit/roms/basic.rom",
    "beebjit/roms/gxr.rom",
    "beebjit/roms/mos3.20/mos.rom",
];
const hash = data => createHash("sha256").update(data).digest("hex");

async function main() {
    for (const name of required) {
        if (!(await stat(new URL(name, dist))).isFile()) throw new Error(`Missing ${name}`);
    }
    const source = JSON.parse(await readFile(new URL("beebjit/SOURCE.json", dist), "utf8"));
    const packaged = JSON.parse(await readFile(new URL("SOURCE.json", installed), "utf8"));
    if (JSON.stringify(source) !== JSON.stringify(packaged) || !source.romsIncluded)
        throw new Error("Emulator source metadata does not match the pinned ROM-inclusive package");
    const checks = (await readFile(new URL("SHA256SUMS", installed), "utf8")).trim().split("\n");
    // All copied runtime files must match the release manifest; its standalone HTML and
    // packaging-only files are not used by Owlet.
    const runtime =
        /^(?:beebjit\.(?:wasm|mjs)|(?:emulator|browser)\.(?:mjs|d\.mts|d\.ts)|roms\/|licenses\/|LICENSE|COPYING|CREDITS|BUILD-INFO\.json|SOURCE\.json)/;
    for (const line of checks) {
        const [expected, name] = line.split("  ");
        if (
            runtime.test(name) &&
            hash(await readFile(new URL("beebjit/" + name, dist))) !== expected
        )
            throw new Error(`Release checksum mismatch: ${name}`);
    }
    async function scan(dir) {
        for (const entry of await readdir(dir, {withFileTypes: true})) {
            const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
            if (entry.isDirectory()) {
                if ([".git", ".cache", "node_modules"].includes(entry.name))
                    throw new Error(`Unexpected directory ${entry.name}`);
                await scan(url);
            } else if (/\.(?:html|m?js|css|map)$/.test(entry.name)) {
                const body = await readFile(url, "utf8");
                if (
                    /api\.bbcmic\.ro|googletagmanager\.com\/gtag\/js|G-F98NVSJENQ|\/Users\/[^/\s]+\/Documents\//.test(
                        body,
                    )
                )
                    throw new Error(`Excluded service or host path in ${url.pathname}`);
            }
        }
    }
    await scan(dist);
    console.log(
        `Static publication audit passed (BeebJIT WASM ${source.version}, ${source.commit})`,
    );
}
main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
