import {createTokeniser} from "jsbeeb/basic";
import {tokeniseBasicII} from "./tokenise-basic-ii.js";
export {tokeniseBasicII, ImplicitLineNumberStep} from "./tokenise-basic-ii.js";

/** Both machines' tokenisers, to choose between with `tokeniserFor`; only the Master's needs to load ROMs. */
export async function createTokenisers() {
    return {master: await createTokeniser(), b: {tokenise: tokeniseBasicII}};
}

/** The tokeniser of the BASIC that the model runs. */
export const tokeniserFor = (tokenisers, model) =>
    model.isMaster ? tokenisers.master : tokenisers.b;
