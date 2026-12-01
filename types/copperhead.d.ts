// copperhead ships JavaScript with no type declarations. These are the only
// internals the scorer touches, declared narrowly on purpose.
//
// STANDARD.md and CLAUDE.md are explicit that copperhead's src/ internals are
// NOT a stable public API: the version is pinned, stamped into every result
// record, and an internals change is a suite-version event. Keeping this
// surface to one module, and to the read-only functions below, is what makes
// that promise cheap to keep.

declare module 'copperhead/dist/kicad/sexp.js' {
  /** An s-expression node: an atom, or a list whose first atom is its tag. */
  export type SexpNode = string | SexpNode[];

  /** Tokenize and parse s-expression text; quoted atoms come back unquoted. */
  export function parseSexp(text: string): SexpNode[];

  /** Every direct child list of `node` tagged `name`. */
  export function children(node: SexpNode, name: string): SexpNode[][];

  /** The first direct child list of `node` tagged `name`. */
  export function child(node: SexpNode, name: string): SexpNode[] | undefined;

  export interface KicadSymbol {
    ref: string;
    value: string;
    footprint?: string | undefined;
    libId?: string | undefined;
  }

  /** Net names visible via labels and power symbols, across all sheets. */
  export function listNets(rootSchematicPath: string): Promise<string[]>;

  /** Non-power symbols across all sheets, sorted by reference designator. */
  export function listSymbols(rootSchematicPath: string): Promise<KicadSymbol[]>;
}

// The harness, never the scorer, also uses copperhead's own footprint mover:
// to build layout tasks' start patches and to apply reference placements. It
// is the writer copperhead's `move_footprint` tool calls, so a reference
// placement takes the same shape a run's placement does, pads turned with it.
declare module 'copperhead/dist/kicad/populate.js' {
  /**
   * Move and optionally rotate one placed footprint, by refdes, returning the
   * new board text. Pad angles are absolute in KiCad, and this turns them.
   */
  export function moveFootprint(boardText: string, ref: string, x: number, y: number, rotation?: number): string;
}
