"""Make citable retrieval passages from the PostgreSQL document trees."""
from collections import Counter, defaultdict
from hashlib import sha256
import re

TARGET_CHARS = 460
TEXT = {'paragraph', 'heading'}


def children(node):
    return node.get('children', [])


def walk(node):
    yield node
    for child in children(node):
        yield from walk(child)


def clean(value):
    value = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]', ' ', str(value or ''))
    return ' '.join(value.split())


def node_text(node):
    value = clean(node.get('text'))
    # A horizontal rule in the source separates sections but carries no evidence.
    if re.fullmatch(r'[-_─ ]{6,}', value):
        return ''
    for inline in node.get('payload', {}).get('inlines', []):
        href = inline.get('href') if inline.get('type') == 'link' else None
        if href and href.startswith(('https://', 'http://')) and href not in value:
            value += ' (' + clean(href) + ')'
    return value


def unique(values):
    return list(dict.fromkeys(values))


def text_groups(nodes, limit=TARGET_CHARS):
    group, length = [], 0
    for node in nodes:
        value = node_text(node)
        if not value:
            continue
        # Keep every character of an unusually long source paragraph and retain its original block ID.
        for offset in range(0, len(value), limit):
            fragment = value[offset:offset + limit]
            if group and length + len(fragment) >= limit:
                yield group
                group, length = [], 0
            group.append((node['id'], fragment))
            length += len(fragment) + 1
    if group:
        yield group


def extent(start, span):
    return str(start + 1) if span == 1 else f'{start + 1}–{start + span}'


def first_location(node):
    return next(iter(node.get('source_locations', [])), {})


def excel_address(row, col):
    letters = ''
    while col >= 0:
        quotient, remainder = divmod(col, 26)
        letters = chr(ord('A') + remainder) + letters
        col = quotient - 1
    return letters + str(row + 1)


def cell_data(cell, table_id, sheet=False):
    meta = cell['payload']
    loc = first_location(cell)
    direct = [(n['id'], node_text(n)) for n in children(cell) if n['kind'] in TEXT and node_text(n)]
    value = ' '.join(v for _, v in direct)
    if not value and meta.get('value') is not None:
        value = clean(str(meta['value']))
    row = loc['row'] if sheet else meta['row']
    col = loc['column'] if sheet else meta['column']
    rowspan = meta.get('rowspan') or 1
    colspan = meta.get('colspan') or 1
    label = loc.get('cellAddress') if sheet else '열 ' + extent(col, colspan)
    if sheet and loc.get('originalMergedRange'):
        merged = loc['originalMergedRange']
        if isinstance(merged, dict):
            start = excel_address(merged['rowStart'], merged['columnStart'])
            end = excel_address(merged['rowEndExclusive'] - 1, merged['columnEndExclusive'] - 1)
            label = f'{start}:{end} 병합'
        else:
            label = str(merged) + ' 병합'
    return {'row': row, 'col': col, 'rowspan': rowspan, 'value': value,
            'label': label, 'ids': [table_id, cell['id'], *(i for i, _ in direct)],
            'cellId': cell['id'], 'address': loc.get('cellAddress'), 'colspan': colspan,
            'originalMerge': loc.get('originalMergedRange'), 'continued': loc.get('mergedContinuation', False)}


def render_row(cells):
    return ' | '.join(f"{c['label']} {c['value']}" for c in cells if c['value'])


def header_context(rows):
    # Refer to the first populated multi-column row, without claiming a human-annotated header.
    for row in sorted(rows)[:4]:
        populated = [c for c in rows[row] if c['value']]
        if len(populated) >= 2:
            return row, populated
    return None, []


class DocumentPassages:
    def __init__(self, record, part):
        self.record = record
        self.part = part
        self.passages = []
        self.counts = Counter()
        self.table_number = 0
        self.file = part.get('filename')
        self.base = self.file or '게시글 본문'

    def emit(self, kind, text, location, anchor, ids, cells=None):
        if not text.strip():
            return
        r, part = self.record, self.part
        # The build and source anchors bind a reusable identifier to the exact content and layout.
        digest = sha256(('\0'.join([r['buildId'], part['id'], anchor, location, text])).encode()).hexdigest()[:18]
        source_url = part.get('source_url') or r['url']
        passage = {
            'id': 'p' + digest, 'kind': kind, 'title': r['title'], 'text': text,
            'location': location, 'articleId': r['articleId'], 'url': source_url, 'articleUrl': r['url'],
            'fileName': self.file, 'role': part['role'], 'fetchedAt': r['fetchedAt'],
            'publishedAt': r['publishedAt'] or r['document'].get('metadata', {}).get('published_on'),
            'reviewState': r['reviewState'],
            'buildId': r['buildId'], 'revisionId': r['revisionId'], 'partId': part['id'],
            'blockId': anchor, 'blockIds': unique([anchor, *ids]),
            'originalSha256': r['originals'][part['id']]
        }
        if cells:
            passage['sourceCells'] = [{
                'tableId': c['ids'][0], 'blockId': c['cellId'], 'row': c['row'], 'column': c['col'],
                'rowspan': c['rowspan'], 'colspan': c['colspan'], 'cellAddress': c['address'],
                'originalMerge': c['originalMerge'], 'continued': c['continued']
            } for c in cells]
        self.passages.append(passage)
        self.counts[kind] += 1

    def paragraphs(self, nodes, location, container_ids=(), context=None):
        by_id = {n['id']: n for n in nodes}
        for group in text_groups(nodes):
            ids = [i for i, _ in group]
            dom_start = first_location(by_id[ids[0]]).get('domPath')
            loc = f'{location} · {dom_start}' if dom_start else location
            value = '\n'.join(s for _, s in group)
            if context and context[1] and context[0] not in ids:
                value = context[1] + '\n' + value
                ids.append(context[0])
            self.emit('paragraph', value, loc, ids[0], [*ids, *container_ids])

    def image(self, node, location, neighbors):
        meta = node.get('payload', {})
        uncertain = meta.get('cell_membership') == 'needs_review'
        self.counts['uncertainImagePlacements'] += int(uncertain)
        codes = [c['payload'] for c in meta.get('original_qr', {}).get('codes', [])
                 if c.get('decoded') is True and c.get('payload')]
        if not codes:
            return
        nearby = [(n['id'], node_text(n)) for n in neighbors if n['kind'] in TEXT and node_text(n)]
        text = '해독된 QR 코드\n' + '\n'.join(unique(codes))
        if uncertain:
            page = first_location(node).get('pageNumber')
            location = f'{self.base} · {page}쪽' if page else self.base
            nearby = []
        if nearby:
            text += '\n인접 문구\n' + '\n'.join(t for _, t in nearby)
        if uncertain:
            text += '\n원문 검수 기록상 특정 셀에 속하는지 불확실함.'
        self.emit('qr', text, location + ' · QR 이미지', node['id'], [i for i, _ in nearby])

    def rows(self, cells, location, context=None, sheet=False):
        rows = defaultdict(list)
        for cell in sorted(cells, key=lambda c: (c['row'], c['col'])):
            # A vertically merged label remains applicable in each covered row.
            for row in range(cell['row'], cell['row'] + cell['rowspan']):
                rows[row].append(cell)
        reference_row, reference_cells = header_context(rows)
        for row, visible in sorted(rows.items()):
            nonempty = [c for c in visible if c['value']]
            if not nonempty:
                continue
            ids = [i for c in nonempty for i in c['ids']]
            text = []
            evidence_cells = list(nonempty)
            # The XLSX extractor may split a single source merge across two page regions.
            if sheet:
                merged = [c['originalMerge'] for c in nonempty if c['originalMerge']]
                for c in visible:
                    if c['continued'] and not c['value'] and c['originalMerge'] in merged:
                        evidence_cells.append(c)
                        ids.extend(c['ids'])
            if context and context[1]:
                ids.append(context[0])
                text.append(context[1])
            if reference_row is not None and row > reference_row:
                text.append(f'표 {reference_row + 1}행 · {render_row(reference_cells)}')
                ids.extend(i for c in reference_cells for i in c['ids'])
                seen = {c['cellId'] for c in nonempty}
                evidence_cells.extend(c for c in reference_cells if c['cellId'] not in seen)
            text.append(f'{row + 1}행 · {render_row(nonempty)}')
            row_loc = f'{location} · {row + 1}행'
            if sheet:
                row_loc += f" ({nonempty[0]['address']}–{nonempty[-1]['address']})"
            self.emit('sheetRow' if sheet else 'tableRow', '\n'.join(text), row_loc, nonempty[0]['cellId'],
                      ids, evidence_cells)

    def table(self, node, location, context):
        self.table_number += 1
        table_loc = f'{location} · 표 {self.table_number}'
        cells = children(node)
        if len(cells) == 1:
            # Notices often use a single HTML cell as a page-layout container for a long list.
            self.sequence(children(cells[0]), table_loc + ' · 1행 1열', [node['id'], cells[0]['id']], context)
            return
        self.rows([cell_data(c, node['id']) for c in cells], table_loc, context)
        for cell in cells:
            for child in children(cell):
                if child['kind'] == 'table':
                    m = cell['payload']
                    nested = f"{table_loc} · {m['row'] + 1}행 {m['column'] + 1}열 내부"
                    self.table(child, nested, None)
                elif child['kind'] == 'image':
                    # Uncertain image-to-cell associations must never be rendered as row facts.
                    self.image(child, location, [])

    def sequence(self, nodes, location, container_ids=(), heading=None):
        pending = []
        previous = heading
        for pos, node in enumerate(nodes):
            kind = node['kind']
            if kind in TEXT:
                if kind == 'heading':
                    self.paragraphs(pending, location, container_ids, heading)
                    pending = []
                    heading = (node['id'], node_text(node))
                pending.append(node)
                if node_text(node):
                    previous = (node['id'], node_text(node))
                continue
            self.paragraphs(pending, location, container_ids, heading)
            pending = []
            if kind == 'table':
                self.table(node, location, previous if previous and len(previous[1]) <= 140 else heading)
            elif kind == 'image':
                near = nodes[max(0, pos - 2):pos] + nodes[pos + 1:pos + 3]
                self.image(node, location, near)
            elif kind == 'page':
                page = node['payload']['page_number']
                self.sequence(children(node), f'{self.base} · {page}쪽')
            previous = heading
        self.paragraphs(pending, location, container_ids, heading)

    def build(self):
        root = self.part['root']
        sheets = defaultdict(list)
        other_nodes = []
        for child in children(root):
            if child['kind'] == 'page' and child['payload'].get('kind') == 'spreadsheet':
                for table in children(child):
                    if table['kind'] != 'table':
                        raise ValueError('Unexpected non-table spreadsheet region')
                    sheet = first_location(table)['sheetName']
                    sheets[sheet].extend(cell_data(c, table['id'], sheet=True) for c in children(table))
            else:
                other_nodes.append(child)
        self.sequence(other_nodes, self.base)
        for sheet, cells in sheets.items():
            self.rows(cells, f'{self.base} · {sheet} 시트', sheet=True)
        return self.passages


def make_corpus(source):
    passages, stats = [], Counter()
    blocks = Counter()
    for record in source['notices']:
        for part in record['document']['parts']:
            nodes = list(walk(part['root']))
            blocks.update(n['kind'] for n in nodes)
            builder = DocumentPassages(record, part)
            items = builder.build()
            if not items:
                raise ValueError('Source part has no searchable evidence: ' + part['id'])
            known = {n['id'] for n in nodes}
            if any(not set(p['blockIds']) <= known for p in items):
                raise ValueError('Citation contains a block from another document')
            passages.extend(items)
            stats.update(builder.counts)
    if len({p['id'] for p in passages}) != len(passages):
        raise ValueError('Duplicate passage identifier')
    return passages, {'passagesByKind': {p: n for p, n in stats.items() if p != 'uncertainImagePlacements'},
                      'uncertainImagePlacements': stats['uncertainImagePlacements'], 'blocksByKind': dict(blocks)}
