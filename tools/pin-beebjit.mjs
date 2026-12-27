// Update only the dependency and its lock entry. npm ci verifies the downloaded
// archive against this digest before the editor build runs.
import {createHash} from "node:crypto";
import {readFileSync, writeFileSync} from "node:fs";

const [version, testedIntegrity] = process.argv.slice(2);
const name = "beebjit-wasm";
const manifest = JSON.parse(readFileSync("package.json"));
const lock = JSON.parse(readFileSync("package-lock.json"));
const entry = lock.packages["node_modules/" + name];
const numeric = /^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}$/;
if (!numeric.test(version) || !numeric.test(entry.version)) throw Error("Expected X.Y.Z");
if (entry.version.localeCompare(version, "en", {numeric: true}) > 0)
    throw Error("Refusing to downgrade BeebJIT");
const url = `https://github.com/tommy9/beebjit-wasm/releases/download/v${version}/beebjit-wasm-${version}-with-roms.tgz`;
let integrity = testedIntegrity;
if (!integrity) {
    const response = await fetch(url);
    if (!response.ok) throw Error(`Release download failed: ${response.status}`);
    integrity =
        "sha512-" +
        createHash("sha512")
            .update(new Uint8Array(await response.arrayBuffer()))
            .digest("base64");
}
if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw Error("Invalid archive digest");
if (entry.version === version && entry.integrity !== integrity)
    throw Error("Archive changed for an existing version");
manifest.dependencies[name] = lock.packages[""].dependencies[name] = url;
Object.assign(entry, {version, resolved: url, integrity});
for (const [path, data] of [
    ["package.json", manifest],
    ["package-lock.json", lock],
])
    writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
console.log(integrity);
