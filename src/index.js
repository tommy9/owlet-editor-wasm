import $ from "jquery";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import rootHtml from "./root.html?raw";
import {OwletEditor} from "./owlet";
import {backwardCompat} from "./tokens";
import "@fortawesome/fontawesome-free/js/all.js";
import "@fortawesome/fontawesome-free/css/all.css";
import "./owlet-editor.less";
import {saveMachine, saveProgram, savedMachine, savedProgram} from "./saved-program";
import {choiceNamed, NoGxr} from "./machines";
import {attributionNodes} from "./attribution-nodes";

const logo = new URL(
    "assets/images/monster.png",
    new URL(import.meta.env.BASE_URL, window.location.href),
).href;

self.MonacoEnvironment = {getWorker: () => new EditorWorker()};

function programUrl(id) {
    //if (window.location.hostname !== "localhost")
    return `https://bbcmic.ro/state/${id}`;
    //return `../assets/${id}`;
}

function updateUiForProgram(id, json, v) {
    $("#like").empty().append(attributionNodes(json, v));
}

window.u = updateUiForProgram;

async function loadCachedProgram(id) {
    const response = await fetch(programUrl(id));
    if (response.status === 200) {
        const json = await response.json();
        json.program = json.toot;
        updateUiForProgram(id, json, 3);
        return json;
    }
    return null;
}

function consumeHash() {
    // "consume" the hash so as not to confuse users. If they need the hash
    // they should click share.
    window.location.hash = "";
}

async function getInitialState(id) {
    if (id) {
        // If we were given a direct id, load that. And put up an error if there was a problem.
        const result = await loadCachedProgram(id);
        if (!result)
            return OwletEditor.stateForBasicProgram(`REM BBC BASIC program ${id} not found\n`);
        return result;
    }

    // Try decoding state from the location hash.
    let maybeState = OwletEditor.decodeStateString(window.location.hash.substring(1));

    if (maybeState !== null) {
        if (maybeState.v === 1) {
            consumeHash();
            if (maybeState.date < 1590994800) {
                maybeState.program = backwardCompat(maybeState.program);
            }
            if (maybeState.id) updateUiForProgram(maybeState.id, maybeState, 1);
            return maybeState;
        }

        if (maybeState.v === 3) {
            consumeHash();
            if (maybeState.src) updateUiForProgram(maybeState.src, maybeState, 3);

            return maybeState;
        }
    }

    // If there's no state in the URL, look at the last program the user had in their browser.
    const lastProgram = savedProgram();
    if (lastProgram !== null)
        return OwletEditor.stateForBasicProgram(lastProgram, choiceNamed(savedMachine()));

    // // Try loading an example program - TODO we will cache in s3
    // const ExampleProgramId = "toot.bas"; // This is the only way I toot now
    // const example = await state(ExampleProgramId);
    // if (example) return OwletEditor.stateForBasicProgram(example.program);

    // Failing loading an example program (e.g. running a local server, or some other
    // error), then use a boring built-in program.
    const FallbackDefaultProgram = [
        "MODE 2",
        "COLOUR RND(7)",
        'PRINT "HELLO WORLD"',
        "GOTO 20",
    ].join("\n");

    return OwletEditor.stateForBasicProgram(
        FallbackDefaultProgram,
        new URLSearchParams(location.search).get("engine") === "jsbeeb" ? undefined : NoGxr,
    );
}

async function initialise() {
    function setTheme(themeName) {
        localStorage.setItem("theme", themeName);
        document.documentElement.className = themeName;
    }

    setTheme("theme-classic");

    $("body").append(rootHtml);

    // if the t parameter is set
    const queryString = window.location.search;
    const urlParams = new URLSearchParams(queryString);
    const t = urlParams.get("t");
    if (t) {
        const $logo = $("#logo");
        $logo.attr("src", logo);
        $logo.css("height", "48px");
        $logo.attr("alt", "BBC Microbot gallery");
        const link = document.querySelector("link[rel*='icon']") || document.createElement("link");
        link.type = "image/x-icon";
        link.rel = "shortcut icon";
        link.href = logo;
        document.title = "BBC Microbot - Owlet Editor";
        $logo.click(() => {
            window.location.href = "https://www.bbcmicrobot.com";
        });
    }

    // Check if we reference a cached tweet on first load and convert it to URL hash

    // A local, same-origin benchmark iframe must not change the user's
    // saved source or machine preference. The full editor and scheduler
    // still run normally.
    const perf = window.parent !== window && urlParams.has("perf-test");
    const owletEditor = new OwletEditor(
        perf ? () => {} : saveProgram,
        perf ? () => {} : saveMachine,
    );

    await owletEditor.initialise(
        perf
            ? OwletEditor.stateForBasicProgram("REM Performance test", NoGxr)
            : await getInitialState(urlParams.get("t")),
    );
    if (perf && owletEditor.emulator.localWasm) {
        window.__beebjitPerf = {
            get machine() {
                return owletEditor.emulator.beeb;
            },
            async run(workload) {
                $("#wasm-pace").val("fast");
                await owletEditor.emulator.setPace("fast");
                await owletEditor.setState(
                    OwletEditor.stateForBasicProgram(workload.source, NoGxr),
                );
                if (owletEditor.emulator.error) throw new Error(owletEditor.emulator.error);
            },
            debug(on) {
                if (owletEditor.basicDebugger.on !== on) owletEditor.basicDebugger.toggle();
            },
            async dispose() {
                await owletEditor.emulator.session.dispose();
            },
        };
    }
    window.onhashchange = () => {
        const state = OwletEditor.decodeStateString(window.location.hash.substring(1));
        if (state) {
            void owletEditor.setState(state).catch(error => owletEditor.emulator.report?.(error));
            consumeHash();
        }
    };
}

initialise().catch(error => {
    const status = document.getElementById("emu_status");
    if (status) status.textContent = error.message || String(error);
    console.error("Owlet initialisation failed", error);
});
