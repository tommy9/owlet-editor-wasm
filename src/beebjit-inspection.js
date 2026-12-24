// Adapt the shared inspection API to Owlet's existing read-only memory and
// video facets. No emulator registers, paging, or guest time are changed.
import {romTitle} from "jsbeeb/basic";

function memoryView(where, master) {
    if (where?.bank === "andy") return {kind: "andy"};
    if (where?.bank !== undefined) return {kind: "bank", bank: where.bank};
    if (where?.shadow !== undefined && (master || where.shadow))
        return {kind: where.shadow ? "shadow" : "main"};
    return undefined;
}

export function inspectionMachine(machine) {
    const master = machine.profile === "Master";
    const peekRange = (address, length, where) =>
        machine.readMemory(address, length, memoryView(where, master));
    return {
        model: {isMaster: master},
        get cycles() {
            return machine.cycles;
        },
        registers: () => machine.registers(),
        memory: {
            peek: (address, where) => machine.peek(address, memoryView(where, master)),
            peekRange,
            bankPagedBy: bank => machine.bankPagedBy(bank),
            banks: () =>
                machine.memoryBanks().map(({bank, kind, rom}) => ({
                    bank,
                    holds:
                        kind === "rom"
                            ? romTitle(peekRange(0x8000, 0x4000, {bank})) || rom
                            : kind === "ram"
                              ? "sideways RAM"
                              : "empty",
                })),
        },
        video: {state: () => machine.getVideoState()},
        captureScreen: () => machine.captureScreen(),
    };
}
