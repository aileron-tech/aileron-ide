# The first Wingbox map in advisory E

The CLI appends one map to the first user message when the impact or
shell module can read a Wingbox index. Advisory E enables this by default.
AILERON_IDE_INITIAL_MAP=0 turns it off. This also lets a live comparison
hold the rest of the IDE constant. The map only offers guidance.

The first line keeps the original file list. An explicit indexed path
takes precedence over a keyword search. The map then distinguishes
requested declarations in the task from existing definitions. It shows
module import directions, public entrypoints and possible places to
connect two modules when the first cannot import the other. The same
module selectors drive pre-edit checks. A permitted module edge is only
one constraint. A particular import may still violate a layer, export or
cycle rule.

For instance, a request to add a cache to a service might yield

    requested lookupWithCache(id: string): number
    imports app -> none | public app/index.ts
    imports api -> app, store
    can compose app + store in api
    defined app/login.ts | lookup(id: string): number

The map reads selected files through the workspace file provider.
It honors respect_gitignore by default and excludes hidden paths, linked
files and node_modules. Related test paths can appear on the first line.
Test contents do not supply implementations or expected values.

The TypeScript AST supplies public declaration headers. For Python and Go
the extractor recognizes simple declaration lines. Complex signatures may
be absent. Backtick-quoted declarations after explicit English creation
verbs supply the requested list. This parser does not infer a complete
specification from free text. Extra declaration text has a 2048-character
budget to limit context growth. The list preserves whole headers.

For executable examples see [QuickJS checks](../2026-12-22-e-checks/README.md).
The map itself does not execute code or claim that a patch works.
