import {basicSaveAddresses, basicSaveAddressesForPage} from "./disc-export.js";
import {makeUEF} from "./UEF.js";

export const TapeFileName = "TWEET";

/** The exported tape: the tokenised `program` as a real BASIC `SAVE` on `machine` would put it on tape. */
export function tapeImage(program, machine) {
    const {load, exec} = basicSaveAddresses(machine);
    return makeUEF(TapeFileName, load, exec, program);
}

/** Source-only tape, using PAGE reported by the booted WASM machine. */
export function sourceTapeImage(program, page, isMaster) {
    const {load, exec} = basicSaveAddressesForPage(page, isMaster);
    return makeUEF(TapeFileName, load, exec, program);
}
