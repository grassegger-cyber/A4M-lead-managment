// The request file for the robot of the operator, in exactly the form the robot accepts
// (newRequests_Potencial_nerozpoznane.xlsx, checked 1. 12. 2026): one sheet "requests", header
// "ICO" / "LOGIN" on a red fill, the IČO as a number without leading zeros (grey, aligned left),
// the protective login as text. Written as raw spreadsheet XML, because a general library would
// change the styles; packed into a .xlsx (zip) here, in the browser or in a test.
import { ROBOT_STYLES_XML, ROBOT_THEME_XML } from './robot-request-parts.ts';

export interface RobotRequest {
	sheet: string;
	icoHeader: string;
	loginHeader: string;
	login: string;
	/** IČO with 8 digits; written as numbers (Excel drops the leading zeros, as in the original). */
	icos: string[];
	now?: Date;
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const escapeXml = (text: string) =>
	text.replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch]!);

function sheetXml(request: RobotRequest): string {
	const login = escapeXml(request.login);
	const last = request.icos.length + 1;
	const rows: string[] = [
		`<row r="1"><c r="A1" s="2" t="inlineStr"><is><t>${escapeXml(request.icoHeader)}</t></is></c><c r="B1" s="1" t="inlineStr"><is><t>${escapeXml(request.loginHeader)}</t></is></c></row>`
	];
	request.icos.forEach((ico, i) => {
		const r = i + 2;
		if (!/^\d{1,8}$/.test(ico)) throw new Error(`Neplatné IČO v souboru pro robota: ${ico}`);
		rows.push(`<row r="${r}"><c r="A${r}" s="6" t="n"><v>${Number(ico)}</v></c><c r="B${r}" t="inlineStr"><is><t>${login}</t></is></c></row>`);
	});
	return (
		'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
		'<sheetPr><outlinePr summaryBelow="1" summaryRight="1"/><pageSetUpPr/></sheetPr>' +
		`<dimension ref="A1:B${last}"/>` +
		'<sheetViews><sheetView tabSelected="1" workbookViewId="0"><selection activeCell="A1" sqref="A1"/></sheetView></sheetViews>' +
		'<sheetFormatPr baseColWidth="8" defaultRowHeight="14.4"/>' +
		'<cols><col width="16.44140625" customWidth="1" style="3" min="1" max="1"/><col width="19.6640625" customWidth="1" min="2" max="2"/></cols>' +
		`<sheetData>${rows.join('')}</sheetData>` +
		'<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><pageSetup orientation="portrait"/>' +
		'<headerFooter><oddHeader></oddHeader><oddFooter>&amp;L&amp;"Aptos"&amp;7 &amp;K000000_x000d_# C2 General</oddFooter>' +
		'<evenHeader></evenHeader><evenFooter></evenFooter><firstHeader></firstHeader><firstFooter></firstFooter></headerFooter>' +
		'</worksheet>'
	);
}

function parts(request: RobotRequest): [string, string][] {
	const now = (request.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
	return [
		[
			'[Content_Types].xml',
			'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'
		],
		[
			'_rels/.rels',
			'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml" Id="rId1"/><Relationship Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml" Id="rId2"/><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml" Id="rId3"/></Relationships>'
		],
		[
			'docProps/app.xml',
			'<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Excel</Application></Properties>'
		],
		[
			'docProps/core.xml',
			'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
				`<dc:creator>A4M</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`
		],
		[
			'xl/_rels/workbook.xml.rels',
			'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml" Id="rId1"/><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml" Id="rId2"/><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml" Id="rId3"/></Relationships>'
		],
		[
			'xl/workbook.xml',
			'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><workbookPr/><bookViews><workbookView visibility="visible" minimized="0" showHorizontalScroll="1" showVerticalScroll="1" showSheetTabs="1" tabRatio="600" firstSheet="0" activeTab="0" autoFilterDateGrouping="1"/></bookViews>' +
				`<sheets><sheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" name="${escapeXml(request.sheet)}" sheetId="1" state="visible" r:id="rId1"/></sheets>` +
				'<definedNames/><calcPr calcId="191028" fullCalcOnLoad="1"/></workbook>'
		],
		['xl/styles.xml', ROBOT_STYLES_XML],
		['xl/theme/theme1.xml', ROBOT_THEME_XML.replace(/^<\?xml[^>]*>\s*/, '')],
		['xl/worksheets/sheet1.xml', sheetXml(request)]
	].map(([name, xml]) => [name, XML_HEAD + xml]);
}

// ---------- zip ----------
const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

export function crc32(data: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
	if (typeof CompressionStream === 'undefined') return null;
	try {
		const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'));
		return new Uint8Array(await new Response(stream).arrayBuffer());
	} catch {
		return null;
	}
}

/** A zip archive of the given files (deflated where the browser can, stored otherwise). */
export async function zip(files: [string, Uint8Array][], date = new Date()): Promise<Uint8Array> {
	const encoder = new TextEncoder();
	const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
	const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
	const chunks: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let offset = 0;
	for (const [name, data] of files) {
		const nameBytes = encoder.encode(name);
		const crc = crc32(data);
		const deflated = await deflateRaw(data);
		const method = deflated && deflated.length < data.length ? 8 : 0;
		const body = method === 8 ? deflated! : data;
		const local = new Uint8Array(30 + nameBytes.length);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true);
		lv.setUint16(6, 0x0800, true); // names in UTF-8
		lv.setUint16(8, method, true);
		lv.setUint16(10, dosTime, true);
		lv.setUint16(12, dosDate, true);
		lv.setUint32(14, crc, true);
		lv.setUint32(18, body.length, true);
		lv.setUint32(22, data.length, true);
		lv.setUint16(26, nameBytes.length, true);
		local.set(nameBytes, 30);
		const entry = new Uint8Array(46 + nameBytes.length);
		const cv = new DataView(entry.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(4, 20, true);
		cv.setUint16(6, 20, true);
		cv.setUint16(8, 0x0800, true);
		cv.setUint16(10, method, true);
		cv.setUint16(12, dosTime, true);
		cv.setUint16(14, dosDate, true);
		cv.setUint32(16, crc, true);
		cv.setUint32(20, body.length, true);
		cv.setUint32(24, data.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint32(42, offset, true);
		entry.set(nameBytes, 46);
		chunks.push(local, body);
		central.push(entry);
		offset += local.length + body.length;
	}
	const centralSize = central.reduce((n, c) => n + c.length, 0);
	const end = new Uint8Array(22);
	const ev = new DataView(end.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, files.length, true);
	ev.setUint16(10, files.length, true);
	ev.setUint32(12, centralSize, true);
	ev.setUint32(16, offset, true);
	const out = new Uint8Array(offset + centralSize + end.length);
	let at = 0;
	for (const part of [...chunks, ...central, end]) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

/** The .xlsx file of the request, as bytes. */
export async function robotRequestXlsx(request: RobotRequest): Promise<Uint8Array> {
	const encoder = new TextEncoder();
	return zip(parts(request).map(([name, xml]) => [name, encoder.encode(xml)]), request.now);
}

/** The same as a Blob, ready for saveBlob(). */
export async function robotRequestBlob(request: RobotRequest): Promise<Blob> {
	const bytes = await robotRequestXlsx(request);
	return new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
