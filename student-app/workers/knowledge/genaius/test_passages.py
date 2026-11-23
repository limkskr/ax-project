import unittest

from passages import DocumentPassages, excel_address


def paragraph(key, value):
    return {'id': key, 'kind': 'paragraph', 'text': value}


def cell(key, row, col, nodes, rowspan=1, colspan=1, **location):
    return {'id': key, 'kind': 'table_cell', 'children': nodes,
            'payload': dict(row=row, column=col, rowspan=rowspan, colspan=colspan),
            'source_locations': [location]}


def table(key, cells):
    return {'id': key, 'kind': 'table', 'children': cells}


def build(nodes):
    part = {'id': 'part', 'role': 'body', 'root': {'kind': 'document_root', 'children': nodes}}
    record = {'title': '학사안내', 'articleId': '1', 'url': 'https://www.kumoh.ac.kr/',
              'fetchedAt': '2026-11-21', 'publishedAt': '2026-11-20', 'revisionId': 'revision',
              'buildId': 'build', 'originals': {'part': 'original'}, 'reviewState': 'pending'}
    return DocumentPassages(record, part).build()


class SourceLayout(unittest.TestCase):
    def test_merged_cell_context_and_nested_table(self):
        nested = table('inside', [cell('inner', 0, 0, [paragraph('inner-text', '내부 원문')])])
        rows = [
            cell('h1', 0, 0, [paragraph('a', '종류')]),
            cell('h2', 0, 1, [paragraph('b', '기준')]),
            cell('category', 1, 0, [paragraph('c', '학부생')], rowspan=2),
            cell('first', 1, 1, [paragraph('d', '선발'), nested]),
            cell('second', 2, 1, [paragraph('e', '제출')], colspan=2),
        ]
        result = build([table('outer', rows)])
        last = next(r for r in result if r['kind'] == 'tableRow' and r['location'].endswith('3행'))
        self.assertIn('학부생', last['text'])
        self.assertIn('열 2–3 제출', last['text'])
        self.assertIn('표 1행', last['text'])
        self.assertEqual(next(c for c in last['sourceCells'] if c['blockId'] == 'category')['rowspan'], 2)
        self.assertNotIn('내부 원문', last['text'])
        self.assertEqual(sum('내부 원문' in r['text'] for r in result), 1)

    def test_uncertain_qr_does_not_claim_cell(self):
        image = {'id': 'qr', 'kind': 'image', 'source_locations': [{'pageNumber': 2}],
                 'payload': {'cell_membership': 'needs_review', 'original_qr': {
                     'codes': [{'decoded': True, 'payload': 'https://www.kosaf.go.kr/'},
                               {'decoded': False, 'payload': 'unverified'}]}}}
        rows = [cell('first', 0, 0, [paragraph('p', '지역'), image]),
                cell('second', 0, 1, [paragraph('q', '학교')])]
        result = build([table('table', rows)])
        qr = next(r for r in result if r['kind'] == 'qr')
        self.assertEqual(qr['location'], '게시글 본문 · 2쪽 · QR 이미지')
        self.assertEqual(qr['blockIds'], ['qr'])
        self.assertNotIn('unverified', qr['text'])
        self.assertNotIn('kosaf', next(r for r in result if r['kind'] == 'tableRow')['text'])

    def test_spreadsheet_rows_join_using_original_cells(self):
        merge = {'rowStart': 0, 'rowEndExclusive': 1, 'columnStart': 0, 'columnEndExclusive': 14}
        def source_cell(key, row, col, value, **extra):
            node = cell(key, row, col, [paragraph(key + '-text', value)] if value else [])
            node['source_locations'] = [dict(row=row, column=col, cellAddress=excel_address(row, col), **extra)]
            return node
        def page(key, cells):
            region = table(key, cells) | {'source_locations': [{'sheetName': '개설'}]}
            return {'kind': 'page', 'payload': {'kind': 'spreadsheet'}, 'children': [region]}
        result = build([
            page('left', [source_cell('a1', 0, 0, '제목', originalMergedRange=merge),
                          source_cell('a2', 1, 0, '교과목명'), source_cell('a3', 2, 0, '기초수학')]),
            page('right', [source_cell('i1', 0, 8, '', originalMergedRange=merge, mergedContinuation=True),
                           source_cell('i2', 1, 8, '여석'), source_cell('i3', 2, 8, '12')])])
        self.assertIn('A1:N1', result[0]['text'])
        self.assertIn('i1', result[0]['blockIds'])
        self.assertIn('A3 기초수학', result[2]['text'])
        self.assertIn('I3 12', result[2]['text'])
        self.assertIn('I2 여석', result[2]['text'])
        self.assertEqual(excel_address(14, 26), 'AA15')


if __name__ == '__main__':
    unittest.main()
