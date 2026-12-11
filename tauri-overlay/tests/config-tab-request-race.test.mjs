import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
function source(file) {
    const relative = `tauri-overlay/src/app/config/${file}`;
    return (
        process.env.SC2_RACE_BASELINE === "1"
            ? execFileSync("git", ["show", `6020dc9:${relative}`], {
                  cwd: root,
                  encoding: "utf8",
              })
            : readFileSync(
                  new URL(`../src/app/config/${file}`, import.meta.url),
                  "utf8",
              )
    ).replaceAll("\r\n", "\n");
}
function javascript(source) {
    return stripTypeScriptTypes(source, { mode: "strip" })
        .replace(/^import\b[\s\S]*?;\s*/gm, "")
        .replace(/^export /gm, "");
}
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}
function harness() {
    const pending = [];
    const observed = { busy: false, status: null, data: null };
    const React = {
        useState(initial) {
            observed.data = initial;
            return [
                initial,
                (update) => {
                    observed.data = update(observed.data);
                },
            ];
        },
        useRef: (current) => ({ current }),
        useCallback: (callback) => callback,
    };
    const load = (request) => {
        const task = deferred();
        pending.push({ ...task, request });
        return task.promise;
    };
    const useHook = new Function(
        "React",
        "loadReplaysRequest",
        "loadPlayersRequest",
        "loadWeekliesRequest",
        "statusMessage",
        javascript(source("hooks/useConfigTabData.ts")) +
            "\nreturn useConfigTabData;",
    )(React, load, load, load, (key) => key);
    const hook = useHook({
        setIsBusy: (busy) => {
            observed.busy = busy;
        },
        safeStatus: (status) => {
            observed.status = status;
        },
    });
    const run = (search, tab = "games") =>
        hook.loadTabData(
            tab,
            true,
            tab === "games"
                ? {
                      gamesRequest: {
                          ...hook.gamesPageRequestRef.current,
                          search,
                      },
                  }
                : {
                      playersRequest: {
                          ...hook.playersPageRequestRef.current,
                          search,
                      },
                  },
        );
    return { run, pending, observed };
}

test("older result/error cannot replace the latest result or status", async () => {
    for (const failOld of [false, true]) {
        const h = harness();
        const old = h.run("old"),
            latest = h.run("latest");
        h.pending[1].resolve({ replays: ["latest"], total_replays: 1 });
        await latest;
        if (failOld) h.pending[0].reject(new Error("old failure"));
        else h.pending[0].resolve({ replays: ["old"] });
        await old;
        assert.deepEqual(h.observed.data.games.rows, ["latest"]);
        assert.equal(h.observed.status, "ui_status_games_refreshed");
    }
});

test("A to B to A uses generation identity, not just an equal request key", async () => {
    const h = harness();
    const first = h.run("A"),
        middle = h.run("B"),
        last = h.run("A");
    h.pending[2].resolve({ replays: ["last A"] });
    await last;
    h.pending[0].resolve({ replays: ["first A"] });
    await first;
    h.pending[1].resolve({ replays: ["B"] });
    await middle;
    assert.deepEqual(h.observed.data.games.rows, ["last A"]);
});

test("stale completions do not clear busy while a current tab request is pending", async () => {
    const h = harness();
    const old = h.run("old"),
        latest = h.run("latest"),
        players = h.run("players", "players");
    h.pending[0].resolve({ replays: [] });
    await old;
    assert.equal(h.observed.busy, true);
    h.pending[1].resolve({ replays: ["latest"] });
    await latest;
    assert.equal(h.observed.busy, true);
    h.pending[2].resolve({ players: ["players"] });
    await players;
    assert.equal(h.observed.busy, false);
});

for (const file of ["GamesTab.tsx", "PlayersTab.tsx"]) {
    test(`${file}: changing query invalidates a pending page number write`, async () => {
        const text = source(`tabs/${file}`);
        const effectEnd =
            text.indexOf("}, [queryPageRequest]);") +
            "}, [queryPageRequest]);".length;
        const marker = text.indexOf("        setCurrentPage(1);", 0);
        const effectStart = text.lastIndexOf("    React.useEffect", marker);
        const sequenceStart = text.lastIndexOf(
            "    const pageLoadSequence",
            marker,
        );
        const handlerStart = text.indexOf("    const handlePageChange =");
        const handlerEnd =
            text.indexOf("\n    );", handlerStart) + "\n    );".length;
        const code =
            (sequenceStart >= 0 ? text.slice(sequenceStart, effectStart) : "") +
            text.slice(effectStart, effectEnd) +
            "\n" +
            text.slice(handlerStart, handlerEnd);
        let page = 1;
        const requests = [],
            effects = [];
        const React = {
            useRef: (current) => ({ current }),
            useEffect: (effect) => effects.push(effect),
            useCallback: (callback) => callback,
        };
        const loadPageRef = {
            current: () => {
                const task = deferred();
                requests.push(task);
                return task.promise;
            },
        };
        const changePage = new Function(
            "React",
            "loadPageRef",
            "setCurrentPage",
            "queryPageRequest",
            "pageRequest",
            javascript(code) + "\nreturn handlePageChange;",
        )(
            React,
            loadPageRef,
            (value) => {
                page = value;
            },
            (page) => ({ page }),
            (page) => ({ page }),
        );
        changePage(2);
        effects[0](); // A filter/search change resets the requested page to 1.
        requests[1].resolve();
        requests[0].resolve();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(page, 1);
    });
}
