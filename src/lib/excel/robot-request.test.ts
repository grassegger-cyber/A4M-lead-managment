// The request file for the robot is read back by an independent library and compared with the
// form the robot accepts. Fictional IČO.
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { crc32, robotRequestXlsx } from './robot-request.ts';

const request = {
	sheet: 'requests',
	icoHeader: 'ICO',
	loginHeader: 'LOGIN',
	login: 'KAJZARJ2',
	icos: ['00012345', '12345678', '01000195'],
	now: new Date('2026-12-14T10:00:00Z')
};

describe('request file for the robot', () => {
	it('computes the zip checksum', () => {
		expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
	});

	it('has the parts, the sheet and the formatting of the original', async () => {
		const bytes = await robotRequestXlsx(request);
		const archive = await JSZip.loadAsync(bytes);
		expect(Object.keys(archive.files).filter((n) => !archive.files[n].dir).sort()).toEqual([
			'[Content_Types].xml',
			'_rels/.rels',
			'docProps/app.xml',
			'docProps/core.xml',
			'xl/_rels/workbook.xml.rels',
			'xl/styles.xml',
			'xl/theme/theme1.xml',
			'xl/workbook.xml',
			'xl/worksheets/sheet1.xml'
		]);
		const sheetXml = await archive.file('xl/worksheets/sheet1.xml')!.async('string');
		expect(sheetXml).toContain('<c r="A1" s="2" t="inlineStr"><is><t>ICO</t></is></c><c r="B1" s="1" t="inlineStr"><is><t>LOGIN</t></is></c>');
		expect(sheetXml).toContain('<c r="A2" s="6" t="n"><v>12345</v></c><c r="B2" t="inlineStr"><is><t>KAJZARJ2</t></is></c>');
		expect(sheetXml).toContain('<dimension ref="A1:B4"/>');
		expect(sheetXml).not.toContain('sharedStrings');

		const workbook = new ExcelJS.Workbook();
		await workbook.xlsx.load(bytes as any);
		expect(workbook.worksheets.map((s) => s.name)).toEqual(['requests']);
		const sheet = workbook.getWorksheet('requests')!;
		expect(sheet.getCell('A1').value).toBe('ICO');
		expect(sheet.getCell('B1').value).toBe('LOGIN');
		expect((sheet.getCell('A1').fill as any).fgColor.argb).toBe('FFFF0000');
		expect((sheet.getCell('B1').fill as any).fgColor.argb).toBe('FFFF0000');
		expect(sheet.getCell('A1').numFmt).toBe('@');
		// IČO as numbers without leading zeros, grey, aligned left; the login as text without a style.
		expect([2, 3, 4].map((r) => sheet.getCell(`A${r}`).value)).toEqual([12345, 12345678, 1000195]);
		expect(sheet.getCell('A2').numFmt).toBe('0');
		expect(sheet.getCell('A2').font.color?.argb).toBe('FF505050');
		expect(sheet.getCell('A2').alignment?.horizontal).toBe('left');
		expect([2, 3, 4].map((r) => sheet.getCell(`B${r}`).value)).toEqual(['KAJZARJ2', 'KAJZARJ2', 'KAJZARJ2']);
		expect(sheet.getCell('B2').fill?.type === 'pattern' && (sheet.getCell('B2').fill as any).pattern === 'solid').toBe(false);
		expect(sheet.getColumn(1).width).toBeCloseTo(16.44, 1);
		expect(sheet.getColumn(2).width).toBeCloseTo(19.66, 1);
		expect(sheet.headerFooter.oddFooter).toContain('C2 General');
		expect(sheet.rowCount).toBe(4);
	});

	it('refuses a value that is not an IČO', async () => {
		await expect(robotRequestXlsx({ ...request, icos: ['12a'] })).rejects.toThrow('Neplatné IČO');
	});
});
