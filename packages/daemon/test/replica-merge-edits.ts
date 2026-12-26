/** Random edits of each type's files, as its editor makes them, and what must hold of the files after a merge. */

import { checkBoardDocuments } from '../../whiteboard-core/src/check.ts';
import { checkDataProject } from '../../data-core/src/check.ts';
import { checkDesignProject } from '../../design-core/src/check.ts';
import { checkDesignSystem } from '../../design-system-core/src/check.ts';
import { generateSystemFiles } from '../../design-system-core/src/generate.ts';
import { checkFilm } from '../../motion-core/src/check.ts';
import { checkSlidesProject } from '../../slides-core/src/check.ts';
import type { FileTree } from '../src/replica/types.ts';
import { bytes, json, sample, text, tree, written, type Chance, type Json, type Tree } from './replica-merge-kit.ts';

export type Edit = (files: Tree, chance: Chance) => void;

export interface Kind {
  type: string;
  base: (chance: Chance) => Tree;
  edits: Record<string, Edit>;
  /** What is wrong with an artifact's files: nothing, when the page opens it as it is. */
  problems: (files: FileTree) => string[];
  /** Fields that are settled without a word when both sides changed them (`path#field`). */
  settled?: RegExp;
  /** Files the page writes from the others: `problems` says whether they fit. */
  generated?: RegExp;
  /** What the page does before it saves. */
  save?: (files: Tree) => void;
}

const alter = (files: Tree, file: string, change: (value: any) => void): void => {
  const value = json(files, file) ?? {};
  change(value);
  files.set(file, bytes(written(file, value)));
};
const move = <T>(list: T[], chance: Chance): void => {
  if (list.length === 0) return;
  const [item] = list.splice(chance.below(list.length), 1);
  list.splice(chance.below(list.length + 1), 0, item!);
};
const texts = (files: FileTree, prefix = ''): Map<string, string> => new Map([...files.keys()].filter((file) => file.startsWith(prefix)).map((file) => [file.slice(prefix.length), text(files, file)!]));
const errors = (found: readonly { level: string; message: string; file?: string; path?: string }[]): string[] => found.filter(({ level }) => level === 'error').map(({ file, path, message }) => `${file ?? path}: ${message}`);
const once = (list: readonly unknown[], what: string): string[] => (new Set(list).size === list.length ? [] : [`${what} names something twice: ${list.join(', ')}`]);
const equalSets = (a: Iterable<string>, b: Iterable<string>, what: string): string[] => {
  const [x, y] = [[...a].sort().join(), [...b].sort().join()];
  return x === y ? [] : [`${what}: ${x} against ${y}`];
};
const at = (chance: Chance): string => new Date(Date.UTC(2026, 0, 1) + chance.below(1e6) * 1000).toISOString();
const listIn = (files: FileTree, prefix: string, end: string): string[] => [...files.keys()].filter((file) => file.startsWith(prefix) && file.endsWith(end)).map((file) => file.slice(prefix.length, -end.length));

/** Installing a design system into a deck or a canvas, copying it again, and taking it out. */
const systems = (index: string): Record<string, Edit> => ({
  'copy a system': (files, chance) => {
    const namespace = chance.pick(['tide', 'dune']);
    alter(files, index, (value) => {
      value.designSystems = [...value.designSystems.filter((record: Json) => record.namespace !== namespace), { namespace, title: namespace, copiedAt: at(chance) }];
    });
    for (const file of [...files.keys()]) if (file.startsWith(`project/ds/${namespace}/`)) files.delete(file);
    for (const name of ['tokens.css', `${chance.pick(['a', 'b'])}.md`]) files.set(`project/ds/${namespace}/${name}`, bytes(`/* ${chance.id()} */\n`));
  },
  'take out a system': (files, chance) => {
    const namespace = chance.pick(['tide', 'dune']);
    alter(files, index, (value) => void (value.designSystems = value.designSystems.filter((record: Json) => record.namespace !== namespace)));
    for (const file of [...files.keys()]) if (file.startsWith(`project/ds/${namespace}/`)) files.delete(file);
  },
});
/** Of two later copies of one system the newer stands. */
const COPIED = /#designSystems\.\w+\.copiedAt$|^project\/ds\//;
const TIDE = { record: { namespace: 'tide', title: 'Tide', copiedAt: '2025-01-01T00:00:00.000Z' }, files: { 'project/ds/tide/tokens.css': '/* first */\n', 'project/ds/tide/a.md': 'first\n' } };
const systemProblems = (files: FileTree, index: string): string[] => [
  ...once(json(files, index).designSystems.map((record: Json) => record.namespace), 'the design systems'),
  ...equalSets(json(files, index).designSystems.map((record: Json) => record.namespace), new Set([...files.keys()].filter((file) => file.startsWith('project/ds/')).map((file) => file.split('/')[2]!)), 'the design systems and their files'),
];

// ---- slides ----------------------------------------------------------------------------------------------------------

const DECK = 'project/deck.json';
const slideFile = (id: string): string => `project/slides/${id}.html`;
const slideHtml = (words: string): string => `<section class="slide"><h1>${words}</h1></section>\n`;

const deckEdit = (change: (deck: any, files: Tree, chance: Chance, id: string) => void): Edit => (files, chance) => {
  const ids = json(files, DECK).order as string[];
  if (ids.length > 0) alter(files, DECK, (deck) => change(deck, files, chance, chance.pick(ids)));
};

const deleteSlide = (deck: any, files: Tree, id: string): void => {
  files.delete(slideFile(id));
  const next = deck.order[deck.order.indexOf(id) + 1];
  deck.order = deck.order.filter((other: string) => other !== id);
  if (deck.cover === id) delete deck.cover;
  delete deck.attachments[id];
  for (const key of Object.keys(deck.moves)) if (key.split(/-?>/).includes(id)) delete deck.moves[key];
  const starts = Object.values(deck.sections).map((section: any) => section.start);
  for (const [key, section] of Object.entries<any>(deck.sections)) {
    if (section.before === id) section.before = next ?? null;
    if (section.start !== id) continue;
    if (next !== undefined && !starts.includes(next)) section.start = next;
    else if (!section.description) delete deck.sections[key];
    else {
      delete section.start;
      Object.assign(section, { before: next ?? null, seq: 0 });
    }
  }
};

export const slides: Kind = {
  type: 'slides',
  base: (chance) => {
    const ids = Array.from({ length: 3 + chance.below(6) }, (_, index) => `s${index}`);
    return tree({
      [DECK]: { v: 4, title: 'Deck', order: ids, sections: { start: { start: 's0' }, middle: { description: 'Middle', start: 's2' } }, faces: {}, moves: { s1: 'fade' }, layouts: [{ id: 'l0', name: 'Split' }], designSystems: [TIDE.record], attachments: { s0: ['a.pdf'], s2: ['b.pdf'] } },
      ...TIDE.files,
      'project/layouts/l0.html': slideHtml('Split'),
      'project/deck.css': '.slide {}\n',
      ...Object.fromEntries(ids.map((id) => [slideFile(id), slideHtml(id)])),
    });
  },
  edits: {
    add: deckEdit((deck, files, chance, id) => {
      const made = `n${chance.id()}`;
      deck.order.splice(deck.order.indexOf(id) + chance.below(2), 0, made);
      files.set(slideFile(made), bytes(slideHtml(made)));
    }),
    duplicate: deckEdit((deck, files, chance, id) => {
      const made = `c${chance.id()}`;
      deck.order.splice(deck.order.indexOf(id) + 1, 0, made);
      files.set(slideFile(made), files.get(slideFile(id))!);
      if (deck.attachments[id]) deck.attachments[made] = deck.attachments[id];
    }),
    delete: deckEdit((deck, files, _chance, id) => deck.order.length > 1 && deleteSlide(deck, files, id)),
    reorder: deckEdit((deck, _files, chance) => move(deck.order, chance)),
    write: deckEdit((_deck, files, chance, id) => void files.set(slideFile(id), bytes(slideHtml(`words ${chance.id()}`)))),
    title: deckEdit((deck, _files, chance) => void (deck.title = chance.id())),
    cover: deckEdit((deck, _files, _chance, id) => void (deck.cover = id)),
    attach: deckEdit((deck, _files, chance, id) => void (deck.attachments[id] = [`${chance.id()}.pdf`])),
    timing: deckEdit((deck, _files, chance, id) => void (deck.moves[id] = chance.id())),
    section: deckEdit((deck, _files, chance, id) => {
      if (!Object.values<any>(deck.sections).some((section) => section.start === id)) deck.sections[`x${chance.id()}`] = { description: chance.id(), start: id };
    }),
    describe: deckEdit((deck, _files, chance) => {
      const key = chance.pick(Object.keys(deck.sections).concat('start'));
      if (deck.sections[key]) deck.sections[key].description = chance.id();
    }),
    'save a layout': (files, chance) => {
      const id = chance.pick(['l0', `l${chance.id()}`]);
      alter(files, DECK, (deck) => void (deck.layouts.some((layout: Json) => layout.id === id) || deck.layouts.push({ id, name: chance.id() })));
      files.set(`project/layouts/${id}.html`, bytes(slideHtml(chance.id())));
    },
    'delete a layout': (files) => {
      alter(files, DECK, (deck) => void (deck.layouts = deck.layouts.filter((layout: Json) => layout.id !== 'l0')));
      files.delete('project/layouts/l0.html');
    },
    ...systems(DECK),
    style: (files, chance) => void files.set('project/deck.css', bytes(`.slide { --x: ${chance.id()} }\n`)),
  },
  problems: (files) => {
    const deck = json(files, DECK);
    const ids = listIn(files, 'project/slides/', '.html');
    const starts = Object.values<any>(deck.sections).flatMap((section) => (section.start === undefined ? [] : [section.start]));
    return [
      ...once(deck.order, 'the order'),
      ...equalSets(deck.order, ids, 'the order and the slides'),
      ...equalSets(deck.layouts.map((layout: Json) => layout.id), listIn(files, 'project/layouts/', '.html'), 'the layouts and their files'),
      ...systemProblems(files, DECK),
      ...once(starts, 'the sections'),
      ...[deck.cover, ...starts, ...Object.values<any>(deck.sections).map((section) => section.before), ...Object.keys(deck.attachments), ...Object.keys(deck.moves)]
        .filter((id) => id != null && !ids.includes(id))
        .map((id) => `the index names ${id}, which is not there`),
      ...errors(checkSlidesProject(texts(files, 'project/'), { lints: false })),
    ];
  },
  settled: COPIED,
};

// ---- design ----------------------------------------------------------------------------------------------------------

const CANVAS = 'project/canvas.json';
const boardFile = (key: string): string => `project/${key}`;
const boardHtml = (words: string): string => `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<script src="./support.js"></script>\n</head>\n<body>\n<x-dc>\n<div>${words}</div>\n</x-dc>\n<script type="text/x-dc" data-dc-script data-props='{"$preview":{"width":800,"height":600}}'>\nclass Component extends DCLogic {}\n</script>\n</body>\n</html>\n`;
const canvasEdit = (change: (canvas: any, files: Tree, chance: Chance, key: string, note: string) => void): Edit => (files, chance) => {
  const canvas = json(files, CANVAS);
  const [keys, notes] = [canvas.order as string[], Object.keys(canvas.notes)];
  if (keys.length > 0 && notes.length > 0) alter(files, CANVAS, (value) => change(value, files, chance, chance.pick(keys), chance.pick(notes)));
};

export const design: Kind = {
  type: 'design',
  base: (chance) => {
    const keys = Array.from({ length: 3 + chance.below(5) }, (_, index) => `B${index}.dc.html`);
    return tree({
      [CANVAS]: {
        v: 3, title: 'Canvas', launch: { view: 'canvas' }, pages: [{ id: 'p0', name: 'One' }, { id: 'p1', name: 'Two' }],
        boards: Object.fromEntries(keys.map((key, index) => [key, { x: index * 900, y: 0, w: 800, h: 600, title: key.slice(0, 2), page: 'p0' }])),
        order: keys, notes: { n0: { x: 0, y: 700, w: 200, h: 100, text: 'a' }, n1: { x: 0, y: 900, w: 200, h: 100, text: 'b' } }, designSystems: [TIDE.record],
      },
      ...TIDE.files,
      ...Object.fromEntries(keys.map((key) => [boardFile(key), boardHtml(key)])),
    });
  },
  edits: {
    move: canvasEdit((canvas, _files, chance, key) => void Object.assign(canvas.boards[key], { x: chance.below(5000), y: chance.below(5000) })),
    retitle: canvasEdit((canvas, _files, chance, key) => void (canvas.boards[key].title = chance.id())),
    write: canvasEdit((_canvas, files, chance, key) => void files.set(boardFile(key), bytes(boardHtml(chance.id())))),
    add: canvasEdit((canvas, files, chance) => {
      const made = `N${chance.id()}.dc.html`;
      canvas.boards[made] = { x: chance.below(5000), y: 0, w: 800, h: 600, title: made.slice(0, 7), page: chance.pick(canvas.pages as { id: string }[]).id };
      canvas.order.splice(chance.below(canvas.order.length + 1), 0, made);
      files.set(boardFile(made), bytes(boardHtml(made)));
    }),
    delete: canvasEdit((canvas, files, _chance, key) => {
      if (canvas.order.length < 2) return;
      delete canvas.boards[key];
      canvas.order = canvas.order.filter((other: string) => other !== key);
      if (canvas.cover === key) delete canvas.cover;
      if (canvas.launch.file === key) canvas.launch = { view: 'canvas' };
      files.delete(boardFile(key));
    }),
    reorder: canvasEdit((canvas, _files, chance) => move(canvas.order, chance)),
    note: canvasEdit((canvas, _files, chance) => void (canvas.notes[`x${chance.id()}`] = { x: chance.below(99), y: 0, w: 200, h: 100, text: chance.id() })),
    'write a note': canvasEdit((canvas, _files, chance, _key, note) => void (canvas.notes[note].text = chance.id())),
    'delete a note': canvasEdit((canvas, _files, _chance, _key, note) => Object.keys(canvas.notes).length > 1 && void delete canvas.notes[note]),
    'raise a note': canvasEdit((canvas, _files, _chance, _key, note) => {
      const { [note]: raised, ...rest } = canvas.notes;
      canvas.notes = { ...rest, [note]: raised };
    }),
    'add a page': canvasEdit((canvas, _files, chance) => void canvas.pages.push({ id: `p${chance.id()}`, name: chance.id() })),
    'to a page': canvasEdit((canvas, _files, chance, key) => void (canvas.boards[key].page = chance.pick(canvas.pages as { id: string }[]).id)),
    'delete a page': canvasEdit((canvas) => {
      const used = new Set([...Object.values<any>(canvas.boards), ...Object.values<any>(canvas.notes)].map((entry) => entry.page));
      canvas.pages = canvas.pages.filter((page: Json, index: number) => index === 0 || used.has(page.id));
    }),
    ...systems(CANVAS),
    cover: canvasEdit((canvas, _files, _chance, key) => void (canvas.cover = key)),
    launch: canvasEdit((canvas, _files, _chance, key) => void (canvas.launch = { view: 'focused', file: key })),
  },
  problems: (files) => {
    const canvas = json(files, CANVAS);
    const keys = listIn(files, 'project/', '.dc.html').map((name) => `${name}.dc.html`);
    const pages = canvas.pages.map((page: Json) => page.id);
    return [
      ...once(canvas.order, 'the order'),
      ...once(pages, 'the pages'),
      ...equalSets(canvas.order, keys, 'the order and the artboards'),
      ...systemProblems(files, CANVAS),
      ...equalSets(Object.keys(canvas.boards), keys, 'the entries and the artboards'),
      ...[canvas.cover, canvas.launch.file].filter((key) => key !== undefined && !keys.includes(key)).map((key) => `the index names ${key}, which is not there`),
      ...[...Object.values<any>(canvas.boards), ...Object.values<any>(canvas.notes)].filter((entry) => entry.page !== undefined && !pages.includes(entry.page)).map((entry) => `nothing is page ${entry.page}`),
      ...errors(checkDesignProject(texts(files, 'project/'))),
    ];
  },
  settled: COPIED,
};

// ---- whiteboard ------------------------------------------------------------------------------------------------------

const META = 'db/board/meta.json';
const elementFile = (id: string): string => `db/elements/${id}.json`;
const boardEdit = (change: (order: string[], files: Tree, chance: Chance, id: string) => void): Edit => (files, chance) => {
  const ids = json(files, META).order as string[];
  if (ids.length > 0) alter(files, META, (meta) => change(meta.order, files, chance, chance.pick(ids)));
};
const drop = (order: string[], id: string): void => void order.splice(order.indexOf(id), 1);
const elementsOf = (files: FileTree): Map<string, any> => new Map(listIn(files, 'db/elements/', '.json').map((id) => [id, json(files, elementFile(id))]));

const deleteElement = (order: string[], files: Tree, id: string): void => {
  files.delete(elementFile(id));
  for (const file of [...files.keys()]) if (file.startsWith(`db/paint/${id}~`)) files.delete(file);
  drop(order, id);
  for (const [other, element] of elementsOf(files)) if (element.from === id || element.to === id) deleteElement(order, files, other);
};

export const whiteboard: Kind = {
  type: 'whiteboard',
  base: (chance) => {
    const ids = Array.from({ length: 4 + chance.below(5) }, (_, index) => `e${index}`);
    return tree({
      [META]: { v: 1, title: 'Board', order: [...ids, 'arrow'] },
      ...Object.fromEntries(ids.map((id, index) => [elementFile(id), index === 3 ? { type: 'shape', kind: 'rect', x: 0, y: 0, w: 100, h: 100, text: 'shape words' } : { type: 'note', x: index * 300, y: 0, w: 200, h: 200, text: `one two three\nfour five ${id}`, color: 'yellow' }])),
      [elementFile('arrow')]: { type: 'arrow', from: 'e0', to: 'e1' },
      'db/board/pages.json': { pages: { p1: { name: 'One', at: 1 } } },
    });
  },
  edits: {
    move: boardEdit((_order, files, chance, id) => alter(files, elementFile(id), (element) => element.type !== 'arrow' && void Object.assign(element, { x: chance.below(5000), y: chance.below(5000) }))),
    restyle: boardEdit((_order, files, chance, id) => alter(files, elementFile(id), (element) => void (element.color = chance.pick(['pink', 'blue', 'green'])))),
    retype: boardEdit((_order, files, chance, id) =>
      alter(files, elementFile(id), (element) => {
        if (element.type === 'arrow') return;
        const words = element.text.split(' ');
        words.splice(chance.below(words.length + 1), chance.below(2), chance.id());
        element.text = words.join(' ');
        element.words = { [chance.id()]: 1 };
      }),
    ),
    add: boardEdit((order, files, chance) => {
      const id = `n${chance.id()}`;
      files.set(elementFile(id), bytes(written(elementFile(id), { type: 'note', x: 0, y: 0, w: 200, h: 200, text: chance.id(), color: 'yellow' })));
      order.push(id);
    }),
    connect: boardEdit((order, files, chance, id) => {
      const to = chance.pick(order);
      if (to === id || json(files, elementFile(id)).type === 'arrow' || json(files, elementFile(to)).type === 'arrow') return;
      const made = `a${chance.id()}`;
      files.set(elementFile(made), bytes(written(elementFile(made), { type: 'arrow', from: id, to })));
      order.push(made);
    }),
    delete: boardEdit((order, files, _chance, id) => order.length > 3 && deleteElement(order, files, id)),
    raise: boardEdit((order, _files, _chance, id) => {
      drop(order, id);
      order.push(id);
    }),
    lower: boardEdit((order, _files, _chance, id) => {
      drop(order, id);
      order.unshift(id);
    }),
    paint: boardEdit((_order, files, chance, id) => alter(files, `db/paint/${id}~${chance.pick(['ada', 'bo'])}.json`, (paint) => void ((paint.brushed ??= {})[chance.id()] = [1, 2]))),
    'add a page': (files, chance) => alter(files, 'db/board/pages.json', ({ pages }) => void (pages[`p${chance.id()}`] = { name: chance.id(), at: chance.below(1000) })),
    'rename a page': (files, chance) => alter(files, 'db/board/pages.json', ({ pages }) => void ((pages[chance.pick(Object.keys(pages))] as any).name = chance.id())),
    'delete a page': (files, chance) => alter(files, 'db/board/pages.json', ({ pages }) => void ((pages[chance.pick(Object.keys(pages))] as any).gone = chance.below(1000))),
    'to a page': boardEdit((_order, files, _chance, id) => alter(files, elementFile(id), (element) => void (element.page = 'p1'))),
    title: (files, chance) => alter(files, META, (meta) => void (meta.title = chance.id())),
    ink: (files, chance) => alter(files, 'db/board/inks.json', (inks) => void ((inks.colors ??= {})[`#${chance.id()}`] = chance.below(1000))),
    timer: (files, chance) => alter(files, 'db/board/timer.json', (timer) => void (timer.endsAt = chance.below(1000))),
  },
  settled: /^db\/board\/(timer|inks)\.json#|#words\b/,
  problems: (files) => {
    const elements = elementsOf(files);
    const documents = new Map([...files.keys()].map((file) => [file.slice(3, -5), json(files, file)]));
    return [
      ...once(json(files, META).order, 'the order'),
      ...equalSets(json(files, META).order, elements.keys(), 'the order and the elements'),
      ...[...elements].flatMap(([id, { from, to }]) => [from, to].filter((end) => typeof end === 'string' && !elements.has(end)).map((end) => `${id} holds on to ${end}, which is not there`)),
      ...listIn(files, 'db/paint/', '.json').filter((name) => !elements.has(name.slice(0, name.lastIndexOf('~')))).map((name) => `paint ${name} is of nothing`),
      ...errors(checkBoardDocuments(documents)),
    ];
  },
};

// ---- motion ----------------------------------------------------------------------------------------------------------

const SCENES = 'db/modules/scenes.json.json';
const sceneFile = (id: string): string => `db/modules/scene-${id}.js.json`;
const filmEdit = (change: (film: any, files: Tree, chance: Chance, scene: any) => void): Edit => (files, chance) => {
  const module = json(files, SCENES);
  const film = JSON.parse(module.text);
  if (film.scenes.length === 0) return;
  change(film, files, chance, chance.pick(film.scenes));
  files.set(SCENES, bytes(written(SCENES, { ...module, text: `${JSON.stringify(film, null, 2)}\n` })));
};
const code = (id: string, words: string): Json => ({ kind: 'js', text: `kit.scene('${id}', (s) => { s.text('${words}'); });\n` });

export const motion: Kind = {
  type: 'motion',
  base: (chance) => {
    const files = sample('motion/bakery');
    const module = json(files, SCENES);
    const film = JSON.parse(module.text);
    for (const id of ['mill', 'field', 'table'].slice(chance.below(3))) {
      film.scenes.push({ id, name: id, dur: 3, desc: id });
      files.set(sceneFile(id), bytes(written(sceneFile(id), code(id, id))));
    }
    files.set(SCENES, bytes(written(SCENES, { ...module, text: `${JSON.stringify(film, null, 2)}\n` })));
    return files;
  },
  edits: {
    write: filmEdit((_film, files, chance, scene) => alter(files, sceneFile(scene.id), (module) => void (module.text += `// ${chance.id()}\n`))),
    share: (files, chance) => alter(files, 'db/modules/shared.js.json', (module) => void (module.text += `// ${chance.id()}\n`)),
    retime: filmEdit((_film, _files, chance, scene) => void (scene.dur = 1 + chance.below(20))),
    rename: filmEdit((_film, _files, chance, scene) => void (scene.name = chance.id())),
    background: filmEdit((film, _files, chance) => void (film.background = `#${String(100000 + chance.below(899999))}`)),
    add: filmEdit((film, files, chance) => {
      const id = `n${chance.id()}`;
      film.scenes.splice(chance.below(film.scenes.length + 1), 0, { id, name: id, dur: 3 });
      files.set(sceneFile(id), bytes(written(sceneFile(id), code(id, 'new'))));
    }),
    delete: filmEdit((film, files, _chance, scene) => {
      if (film.scenes.length < 2) return;
      film.scenes = film.scenes.filter((other: Json) => other !== scene);
      files.delete(sceneFile(scene.id));
    }),
    reorder: filmEdit((film, _files, chance) => move(film.scenes, chance)),
    title: (files, chance) => alter(files, 'db/film/meta.json', (meta) => void Object.assign(meta, { title: chance.id(), updatedAt: chance.below(1000) })),
    asset: (files, chance) => void files.set(`db/assets/${chance.pick(['a', 'b'])}.json`, bytes(written('db/', { ref: `/_blob/${'0'.repeat(26)}${chance.below(0xffffff).toString(16).padStart(6, '0')}`, mime: 'image/png', w: 1, h: 1 }))),
    'delete a version': (files) => {
      for (const file of [...files.keys()]) if (file.includes('vnight1')) files.delete(file);
      if (listIn(files, 'db/versions/', '.json').length === 0) files.delete('db/film/versions.json');
    },
    'edit a version': (files, chance) => {
      if (files.has('db/versions/vnight1.json')) alter(files, 'db/version-modules/vnight1.shared.js.json', (module) => void (module.text += `// ${chance.id()}\n`));
    },
    'copy a version': (files, chance) => {
      const id = `v${chance.id()}`;
      alter(files, 'db/film/versions.json', (mark) => void (mark.v = 1));
      for (const file of [...files.keys()]) if (file.startsWith('db/modules/')) files.set(`db/version-modules/${id}.${file.slice('db/modules/'.length)}`, bytes(written(file, { ...json(files, file), of: id })));
      files.set(`db/versions/${id}.json`, bytes(written('db/', { v: 1, name: id, n: 3 })));
    },
  },
  settled: /#(updatedAt|n)$|^db\/film\/versions\.json#/,
  problems: (files) => {
    const film = JSON.parse(json(files, SCENES).text);
    const versions = listIn(files, 'db/versions/', '.json');
    return [
      ...once(film.scenes.map((scene: Json) => scene.id), 'the scenes'),
      ...equalSets(film.scenes.map((scene: Json) => scene.id), listIn(files, 'db/modules/scene-', '.js.json'), 'the scene list and its files'),
      ...listIn(files, 'db/version-modules/', '.json').filter((name) => !versions.includes(name.split('.')[0]!)).map((name) => `${name} is of no version`),
      ...(files.has('db/film/versions.json') === versions.length > 0 ? [] : ['the mark of other versions is wrong']),
      ...errors(checkFilm(new Map([...texts(files, 'db/')].map(([file, said]) => [file.slice(0, -5), said])))),
    ];
  },
};

// ---- data ------------------------------------------------------------------------------------------------------------

const DRAFT = 'db/drafts/d1.json';
const datasetEdit = (change: (set: any, chance: Chance, files: Tree, file: string) => void): Edit => (files, chance) => {
  const names = listIn(files, 'db/datasets/', '.json').filter((name) => name !== 'broken');
  if (names.length === 0) return;
  const file = `db/datasets/${chance.pick(names)}.json`;
  alter(files, file, (set) => change(set, chance, files, file));
};

export const data: Kind = {
  type: 'data',
  base: () => new Map([...sample('data/sales-and-signups'), ...tree({ [DRAFT]: { kind: 'edit', by: 'Ada', at: 5, base: 'r1', editors: { ada: 1 } }, 'db/drafts/d1/files/app.js.json': { text: 'draw(2);' } })]),
  edits: {
    rename: datasetEdit((set, chance) => void (set.title = chance.id())),
    describe: datasetEdit((set, chance) => void (set.description = chance.id())),
    refresh: datasetEdit((set, chance) => void (set.updated = { at: new Date(chance.below(1e9) * 1000).toISOString(), by: chance.id() })),
    stale: datasetEdit((set, chance) => void (set.staleAfterHours = 1 + chance.below(100))),
    delete: (files) => void files.delete('db/datasets/unused.json'),
    add: (files, chance) => void files.set(`db/datasets/n${chance.id()}.json`, files.get('db/datasets/orders.json')!),
    code: (files, chance) => alter(files, 'db/files/app.js.json', (file) => void Object.assign(file, { text: `${file.text}// ${chance.id()}\n`, edit: { by: 'x', byAt: new Date(chance.below(1e9) * 1000).toISOString() } })),
    style: (files, chance) => alter(files, 'db/files/app.css.json', (file) => void (file.text += `/* ${chance.id()} */\n`)),
    title: (files, chance) => alter(files, 'db/dash/meta.json', (meta) => void (meta.title = chance.id())),
    row: (files, chance) => alter(files, 'db/data/team/plan.json', (plan) => void ((plan[`r${chance.below(4)}`] ??= {})[chance.pick(['owner', 'due'])] = chance.id())),
    draft: (files, chance) => {
      if (!files.has(DRAFT)) return;
      alter(files, DRAFT, (draft) => void ((draft.at = chance.below(1000)), (draft.editors[chance.id()] = draft.at)));
      const file = `db/drafts/d1/files/${chance.pick(['app.js', 'app.css'])}.json`;
      files.set(file, bytes(written(file, { text: chance.id() })));
    },
    'end a draft': (files) => {
      for (const file of [...files.keys()]) if (file.startsWith('db/drafts/')) files.delete(file);
    },
    live: (files, chance) => void files.set('db/data/live.json', bytes(written('db/', { at: new Date(chance.below(1e9) * 1000).toISOString() }))),
  },
  settled: /#(updated|edit)\b|^db\/data\/live|^db\/drafts\/d1\.json#at$/,
  problems: (files) => [
    ...(files.has(DRAFT) || ![...files.keys()].some((file) => file.startsWith('db/drafts/')) ? [] : ['a draft without its record']),
    ...errors(checkDataProject(new Map([...texts(files, 'db/')].map(([file, said]) => [file.slice(0, -5), said])))),
  ],
};

// ---- design system ---------------------------------------------------------------------------------------------------

const INDEX = 'project/design-system.json';
const TOKENS = 'project/tokens.json';
const tokenEdit = (change: (tokens: any[], chance: Chance, token: any) => void): Edit => (files, chance) =>
  alter(files, TOKENS, (tokens) => change(tokens.color.tokens, chance, chance.pick(tokens.color.tokens as Json[])));
const generated = (files: FileTree): Record<string, string | null> => generateSystemFiles({ files: texts(files, 'project/') });

export const designSystem: Kind = {
  type: 'design-system',
  base: () => {
    const files = sample('design-system/tidepool');
    saveSystem(files);
    return files;
  },
  edits: {
    recolor: tokenEdit((_tokens, chance, token) => void (token.value = { ...(typeof token.value === 'object' ? token.value : {}), [chance.pick(['light', 'dark'])]: `#${String(100000 + chance.below(899999))}` })),
    describe: tokenEdit((_tokens, chance, token) => void (token.usage = chance.id())),
    'add a color': tokenEdit((tokens, chance) => void tokens.splice(chance.below(tokens.length + 1), 0, { name: `n${chance.id()}`, value: { light: '#111111', dark: '#eeeeee' }, usage: 'New.' })),
    'add an alias': tokenEdit((tokens, chance, token) => void tokens.push({ name: `a${chance.id()}`, value: `{${token.name}}`, usage: 'Alias.' })),
    'delete a color': tokenEdit((tokens, _chance, token) => {
      if (tokens.length > 4 && !JSON.stringify(tokens).includes(`{${token.name}}`)) tokens.splice(tokens.indexOf(token), 1);
    }),
    component: (files, chance) => void files.set(`project/components/${chance.pick(['Cover', 'Specimen'])}/README.md`, bytes(`# Component\n\n${chance.id()}\n`)),
    'new component': (files, chance) => {
      const name = `C${chance.id()}`;
      files.set(`project/components/${name}/README.md`, bytes(`# ${name}\n`));
      files.set(`project/components/${name}/preview.html`, bytes(`<p>${name}</p>\n`));
    },
    readme: (files, chance) => void files.set('project/README.md', bytes(`${chance.id()}\n\n${text(files, 'project/README.md')}`)),
    title: (files, chance) => alter(files, INDEX, (index) => void (index.title = chance.id())),
    group: (files, chance) => alter(files, INDEX, (index) => move(index.groups, chance)),
    picture: (files, chance) => {
      const name = `x${chance.id()}.svg`;
      alter(files, INDEX, (index) => void index.assetGroups.Marks.order.splice(chance.below(3), 0, name));
      files.set(`project/assets/Marks/${name}`, bytes('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>\n'));
    },
    'last change': (files, chance) => alter(files, INDEX, (index) => void (index.lastChange = { by: chance.id(), at: at(chance) })),
    theme: (files, chance) => alter(files, TOKENS, ({ color }) => void (chance.pick(color.themes as any[]).name = chance.id())),
  },
  save: saveSystem,
  settled: /#lastChange\b/,
  generated: /^project\/(tokens\.css|manifest\.json|api\/)/,
  problems: (files) => {
    const stale = Object.entries(generated(files)).filter(([file, said]) => (said === null ? files.has(`project/${file}`) : text(files, `project/${file}`) !== said));
    return [...stale.map(([file]) => `${file} is not what its sources generate`), ...errors(checkDesignSystem(texts(files, 'project/')))];
  },
};

function saveSystem(files: Tree): void {
  for (const [file, said] of Object.entries(generated(files))) {
    if (said === null) files.delete(`project/${file}`);
    else files.set(`project/${file}`, bytes(said));
  }
}

// ---- comments, on a page ---------------------------------------------------------------------------------------------

const COMMENTS = 'comments.json';
const people = [{ kind: 'user', name: 'Ada' }, { kind: 'user', name: 'Bo' }, { kind: 'agent', name: 'Claude' }];
const message = (chance: Chance): Json => ({ id: `m${chance.id()}`, author: chance.pick(people), text: `said ${chance.id()}`, at: at(chance) });
const threadEdit = (change: (thread: any, chance: Chance, all: any, files: Tree) => void): Edit => (files, chance) =>
  alter(files, COMMENTS, (all) => {
    if (all.threads.length === 0) return;
    const thread = chance.pick(all.threads as Json[]);
    change(thread, chance, all, files);
    if (all.threads.includes(thread)) thread.updatedAt = at(chance);
  });
const newThread = (chance: Chance, n: number): Json => {
  const first = message(chance);
  return { id: `t${chance.id()}`, n, anchor: { path: chance.id() }, label: chance.id(), location: 'Page', status: 'open', createdAt: first.at, updatedAt: first.at, messages: [first] };
};

export const comments: Kind = {
  type: 'page',
  base: (chance) => {
    const threads = Array.from({ length: 1 + chance.below(4) }, (_, index) => newThread(chance, index + 1));
    for (const thread of threads) for (let count = chance.below(3); count > 0; count--) thread.messages.push(message(chance));
    return tree({ 'index.html': '<h1>Page</h1>\n', 'site/a.css': 'a {}\n', 'db/list/one.json': { a: 1, b: { c: 2, d: 3 } }, [COMMENTS]: { version: 1, next: threads.length + 1, threads } });
  },
  edits: {
    start: (files, chance) => alter(files, COMMENTS, (all) => void all.threads.push(newThread(chance, all.next++))),
    reply: threadEdit((thread, chance, _all, files) => {
      const said = message(chance);
      thread.messages.push(said);
      if (chance.below(3) === 0) files.set(`_comments/${said.id}/marked.png`, bytes(chance.id()));
    }),
    edit: threadEdit((thread, chance) => void Object.assign(chance.pick(thread.messages as Json[]), { text: `edited ${chance.id()}`, editedAt: at(chance) })),
    react: threadEdit((thread, chance) => void ((chance.pick(thread.messages as Json[]) as any).reactions ??= []).push({ emoji: chance.id(), author: people[0], at: at(chance) })),
    resolve: threadEdit((thread, chance) => void Object.assign(thread, { status: 'resolved', resolvedAt: at(chance), resolvedBy: people[1] })),
    reopen: threadEdit((thread) => {
      thread.status = 'open';
      delete thread.resolvedAt;
      delete thread.resolvedBy;
    }),
    'delete a thread': threadEdit((thread, _chance, all, files) => {
      all.threads.splice(all.threads.indexOf(thread), 1);
      for (const { id } of thread.messages) files.delete(`_comments/${id}/marked.png`);
    }),
    'delete a message': threadEdit((thread, chance, _all, files) => {
      if (thread.messages.length < 2) return;
      const [gone] = thread.messages.splice(1 + chance.below(thread.messages.length - 1), 1);
      files.delete(`_comments/${gone.id}/marked.png`);
    }),
    agent: threadEdit((thread, chance) => void (thread.agent = { status: 'sent', sentAt: at(chance) })),
    page: (files, chance) => void files.set(chance.pick(['index.html', 'site/a.css', 'new.js']), bytes(chance.id())),
    row: (files, chance) => files.has('db/list/one.json') && alter(files, 'db/list/one.json', (doc) => void (chance.below(2) ? (doc.a = chance.id()) : (doc.b[chance.pick(['c', 'd', 'e'])] = chance.id()))),
    'delete a file': (files, chance) => void files.delete(chance.pick(['site/a.css', 'db/list/one.json'])),
  },
  problems: (files) => {
    if (!files.has(COMMENTS)) return ['no comments'];
    const { next, threads } = json(files, COMMENTS);
    const messages = threads.flatMap((thread: Json) => thread.messages.map((said: Json) => said.id));
    return [
      ...once(threads.map((thread: Json) => thread.n), 'the numbers'),
      ...once(threads.map((thread: Json) => thread.id), 'the threads'),
      ...once(messages, 'the messages'),
      ...threads.filter((thread: Json) => !(thread.n < next) || thread.messages.length === 0).map((thread: Json) => `thread ${thread.id} is not whole`),
      ...[...files.keys()].filter((file) => file.startsWith('_comments/') && !messages.includes(file.split('/')[1])).map((file) => `${file} is of no message`),
    ];
  },
};

export const KINDS: readonly Kind[] = [slides, design, whiteboard, motion, data, designSystem, comments];
