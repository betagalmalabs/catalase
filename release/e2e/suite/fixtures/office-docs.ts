import fs from 'node:fs';
import path from 'node:path';

/**
 * Builders for the Office documents the 1.0.25 viewers are supposed to render.
 *
 * WHY THESE ARE GENERATED RATHER THAN CHECKED IN. A binary fixture committed to the repo is
 * a fixture nobody can review: when the `.pptx` test fails, the only way to tell a broken
 * viewer from a malformed fixture is to unzip the blob and read the XML by hand. These
 * builders put the exact XML the test depends on in plain sight next to the assertion, so a
 * failure is attributable. They also keep the suite's "no binary blobs" property, which is
 * what let `fixtures/sample-project` stay gitignored and regenerated.
 *
 * The three viewers parse their input three genuinely different ways, so the documents have
 * to be real OOXML rather than anything simpler:
 *   - `.docx` goes through mammoth, which reads `word/document.xml` and needs the package
 *     relationships to find it;
 *   - `.xlsx` goes through SheetJS, which needs the workbook, its rels, and a sheet;
 *   - `.pptx` is parsed by the app itself by splitting slide XML on `<a:p`, so its slides
 *     only need to be well-formed enough to contain real `<a:t>` runs.
 *
 * STORED, NOT DEFLATED. The writer below emits method-0 (uncompressed) entries. That is
 * fully valid ZIP — both mammoth and SheetJS read it without complaint — and it avoids
 * pulling in a compression dependency for the sake of fixtures measured in kilobytes.
 */

const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

/** Minimal stored-mode ZIP writer — enough for an OOXML package, nothing more. */
function writeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const crc = crc32(entry.data);
    const size = entry.data.length;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: stored
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x2821, 12); // mod date — a fixed date keeps builds reproducible
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, entry.data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x2821, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + size;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralDir, eocd]);
}

const text = (s: string): Buffer => Buffer.from(s, 'utf-8');

const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** The paragraph text the `.docx` fixture contains, asserted on by the viewer test. */
export const DOCX_PARAGRAPHS = [
  'Catalase docx viewer fixture',
  'The second paragraph exists so the viewer has to render more than one.',
];

export function writeDocx(filePath: string, paragraphs: string[] = DOCX_PARAGRAPHS): void {
  const body = paragraphs.map(
    (p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`
  ).join('');

  const zip = writeZip([
    {
      name: '[Content_Types].xml',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
          `<Default Extension="xml" ContentType="application/xml"/>` +
          `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
          `</Types>`
      ),
    },
    {
      name: '_rels/.rels',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="${RELS_NS}">` +
          `<Relationship Id="rId1" Type="${OFFICE_REL}/officeDocument" Target="word/document.xml"/>` +
          `</Relationships>`
      ),
    },
    {
      name: 'word/document.xml',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
          `<w:body>${body}</w:body></w:document>`
      ),
    },
  ]);

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, zip);
}

/**
 * The `.xlsx` fixture's cells. Two sheets on purpose: the per-sheet tab strip is only
 * rendered when there is more than one, so a single-sheet fixture could not test it.
 */
export const XLSX_SHEETS = {
  Budget: [
    ['Item', 'Cost'],
    ['Licence', '0'],
  ],
  Notes: [['Second sheet so the tab strip has something to switch to']],
};

/**
 * `sheets` defaults to the test fixture above. The screenshot tool passes a richer
 * workbook instead: the test fixture is deliberately minimal so its assertions stay
 * readable, but a two-row table makes a poor User Guide image of "a real table with a tab
 * per sheet". Tests and screenshots want different things from the same builder, so the
 * content is a parameter rather than a shared constant either side would have to compromise
 * on.
 */
export function writeXlsx(
  filePath: string,
  sheets: Record<string, string[][]> = XLSX_SHEETS
): void {
  const sheetNames = Object.keys(sheets);

  const sheetXml = (rows: string[][]): Buffer => {
    const body = rows
      .map((row, r) => {
        const cells = row
          .map((value, c) => {
            const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
            // Inline strings keep the package to one part per sheet: no sharedStrings.xml,
            // and nothing for the two files to disagree about.
            return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`;
          })
          .join('');
        return `<row r="${r + 1}">${cells}</row>`;
      })
      .join('');
    return text(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetData>${body}</sheetData></worksheet>`
    );
  };

  const entries: ZipEntry[] = [
    {
      name: '[Content_Types].xml',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
          `<Default Extension="xml" ContentType="application/xml"/>` +
          `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
          sheetNames
            .map(
              (_, i) =>
                `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
            )
            .join('') +
          `</Types>`
      ),
    },
    {
      name: '_rels/.rels',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="${RELS_NS}">` +
          `<Relationship Id="rId1" Type="${OFFICE_REL}/officeDocument" Target="xl/workbook.xml"/>` +
          `</Relationships>`
      ),
    },
    {
      name: 'xl/workbook.xml',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
          `xmlns:r="${OFFICE_REL}"><sheets>` +
          sheetNames
            .map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
            .join('') +
          `</sheets></workbook>`
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="${RELS_NS}">` +
          sheetNames
            .map(
              (_, i) =>
                `<Relationship Id="rId${i + 1}" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
            )
            .join('') +
          `</Relationships>`
      ),
    },
  ];

  sheetNames.forEach((name, i) => {
    entries.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: sheetXml(sheets[name]),
    });
  });

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, writeZip(entries));
}

/** The `.pptx` fixture's slides, one array of paragraph runs per slide. */
export const PPTX_SLIDES = [
  ['First slide title', 'A bullet on the first slide'],
  ['Second slide title'],
];

export function writePptx(filePath: string): void {
  const slideXml = (paragraphs: string[]): Buffer =>
    text(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ` +
        `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>` +
        `<p:sp><p:txBody>` +
        paragraphs
          .map((p) => `<a:p><a:r><a:t>${p}</a:t></a:r></a:p>`)
          .join('') +
        `</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    );

  const entries: ZipEntry[] = [
    {
      name: '[Content_Types].xml',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
          `<Default Extension="xml" ContentType="application/xml"/>` +
          `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
          PPTX_SLIDES.map(
            (_, i) =>
              `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
          ).join('') +
          `</Types>`
      ),
    },
    {
      name: '_rels/.rels',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="${RELS_NS}">` +
          `<Relationship Id="rId1" Type="${OFFICE_REL}/officeDocument" Target="ppt/presentation.xml"/>` +
          `</Relationships>`
      ),
    },
    {
      name: 'ppt/presentation.xml',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ` +
          `xmlns:r="${OFFICE_REL}"><p:sldIdLst>` +
          PPTX_SLIDES.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('') +
          `</p:sldIdLst></p:presentation>`
      ),
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: text(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="${RELS_NS}">` +
          PPTX_SLIDES.map(
            (_, i) =>
              `<Relationship Id="rId${i + 1}" Type="${OFFICE_REL}/slide" Target="slides/slide${i + 1}.xml"/>`
          ).join('') +
          `</Relationships>`
      ),
    },
  ];

  PPTX_SLIDES.forEach((paragraphs, i) => {
    entries.push({ name: `ppt/slides/slide${i + 1}.xml`, data: slideXml(paragraphs) });
  });

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, writeZip(entries));
}
