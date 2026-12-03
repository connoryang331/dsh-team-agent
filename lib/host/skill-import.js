import { lstat, mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import { inspectFileSkill, MAX_SKILL_BODY_BYTES } from '../runtime/skill-provider.js';

export const MAX_SKILL_IMPORT_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
const MANIFEST = 'SKILL.md';
const imports = new Set();
const publishDelays = [0, 50, 150, 350, 800];
const transientRenameErrors = new Set(['EACCES', 'EBUSY', 'EPERM']);

function importError(message, { code = 'E_INVALID_SKILL_PACK', status = 400, details } = {}) {
	return Object.assign(new Error(message), { code, status, details });
}

function packTooLarge() {
	return importError('Skill package exceeds the import size limit.', { code: 'E_SKILL_PACK_TOO_LARGE', status: 413 });
}

function filePath(path) {
	if (typeof path !== 'string' || !path.isWellFormed() || path.split('/').some((part) => (
		part === '' || /[. ]$/.test(part) || /[\x00-\x1f<>:"\\|?*]/.test(part)
		|| /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
	))) throw importError('Skill package contains an invalid file path.');
	return path;
}

function base64(value) {
	if (typeof value !== 'string' || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]|=[^=]|={3}/.test(value)) {
		throw importError('Skill package contains invalid file data.');
	}
	return Buffer.from(value, 'base64');
}

async function zipFiles(encoded) {
	try {
		const zip = await yauzl.fromBufferPromise(base64(encoded), { validateEntrySizes: true });
		if (zip.entryCount > MAX_FILES) throw packTooLarge();
		const files = [];
		let expanded = 0;
		for await (const entry of zip.eachEntry()) {
			const directory = entry.fileName.endsWith('/');
			const path = filePath(directory ? entry.fileName.slice(0, -1) : entry.fileName);
			const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
			if (kind && kind !== (directory ? 0o040000 : 0o100000)) {
				throw importError('Skill package may contain only regular files and directories.');
			}
			if (directory) continue;
			if (entry.uncompressedSize > MAX_FILE_BYTES) throw packTooLarge();
			expanded += entry.uncompressedSize;
			if (expanded > MAX_EXPANDED_BYTES) throw packTooLarge();
			files.push({
				path,
				size: entry.uncompressedSize,
				async read() {
					let bytes;
					try {
						bytes = await buffer(await zip.openReadStreamPromise(entry));
					} catch {
						throw importError('A file in the ZIP skill package could not be read.');
					}
					if (crc32(bytes) !== entry.crc32) throw importError('A file in the ZIP skill package failed its checksum.');
					return bytes;
				},
			});
		}
		return files;
	} catch (error) {
		if (error?.status) throw error;
		throw importError('The ZIP or .skill package could not be opened.');
	}
}

async function readPack(payload) {
	const hasArchive = typeof payload?.zipBase64 === 'string';
	const hasFiles = Array.isArray(payload?.files);
	if (hasArchive === hasFiles) throw importError('Upload one skill folder or one ZIP/.skill package.');
	if (hasFiles && payload.files.length > MAX_FILES) throw packTooLarge();
	const files = hasArchive ? await zipFiles(payload.zipBase64) : payload.files.map((file) => {
		const bytes = base64(file?.contentBase64);
		if (bytes.length > MAX_FILE_BYTES) throw packTooLarge();
		return { path: filePath(file?.path), size: bytes.length, read: () => bytes };
	});
	const manifests = files.filter((file) => posix.basename(file.path) === MANIFEST)
		.sort((a, b) => a.path.length - b.path.length);
	if (!manifests.length) throw importError('The skill package is missing SKILL.md.');
	const manifest = manifests[0];
	const folder = posix.dirname(manifest.path);
	const prefix = folder === '.' ? '' : folder + '/';
	if (manifests.some((file) => !file.path.startsWith(prefix))) {
		throw importError('Select one skill package per import.');
	}
	if (manifest.size > MAX_SKILL_BODY_BYTES) throw packTooLarge();
	const selected = files.filter((file) => file.path.startsWith(prefix))
		.map((file) => ({ ...file, path: file.path.slice(prefix.length) }));
	const paths = new Set(selected.map((file) => file.path.normalize('NFC').toLowerCase()));
	if (paths.size !== selected.length) throw importError('The skill package contains duplicate file paths.');
	for (const path of paths) {
		for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
			if (paths.has(parent)) throw importError('The skill package uses a file as a directory.');
		}
	}
	const markdown = await manifest.read();
	let text;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(markdown);
	} catch {
		throw importError('SKILL.md must be UTF-8 text.');
	}
	const metadata = inspectFileSkill(text);
	if (metadata.problem || metadata.name.length > 64) {
		throw importError('SKILL.md needs a valid skill name, description, and invocation settings.', {
			details: { reason: metadata.problem ?? 'name-too-long' },
		});
	}
	if (!metadata.invocation.modelInvocable) throw importError('This skill disables model invocation.');
	return { name: filePath(metadata.name), selected, markdown };
}

async function installRoot(baseDir, project) {
	let root = await realpath(baseDir);
	if (!(await stat(root)).isDirectory()) throw importError('The skill destination must be a directory.');
	for (const segment of project ? ['.dsh', 'skills'] : ['skills']) {
		root = join(root, segment);
		await mkdir(root).catch((error) => { if (error.code !== 'EEXIST') throw error; });
		if (!(await lstat(root)).isDirectory()) throw importError('The skill destination must be a real directory.');
	}
	return root;
}

async function pathExists(path) {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (error.code === 'ENOENT') return false;
		throw error;
	}
}

/** Both upload formats create one complete, discoverable DSH skill directory. */
export async function installSkillPack(payload, { baseDir, project, installedNames, confirm, moveDirectory = rename }) {
	const { name, selected, markdown } = await readPack(payload);
	const conflict = () => importError('A skill with this name is already installed or being imported.', {
		code: 'E_SKILL_EXISTS', status: 409, details: { name },
	});
	if (installedNames?.has(name)) throw conflict();
	const root = await installRoot(baseDir, project);
	const target = join(root, name);
	const checkDestination = async () => {
		if (await pathExists(target) || await pathExists(target + '.md')) throw conflict();
	};
	if (imports.has(target)) throw conflict();
	imports.add(target);
	let temporary;
	try {
		await checkDestination();
		// DSH scans every immediate child of the skill root, including most dot directories.
		temporary = await mkdtemp(join(dirname(root), '.agent-team-skill-'));
		for (const file of selected) {
			const destination = join(temporary, file.path);
			await mkdir(dirname(destination), { recursive: true });
			await writeFile(destination, file.path === MANIFEST ? markdown : await file.read(), { flag: 'wx' });
		}
		for (const [attempt, pause] of publishDelays.entries()) {
			if (pause > 0) await delay(pause);
			await checkDestination();
			try {
				await moveDirectory(temporary, target);
				break;
			} catch (error) {
				if (attempt === publishDelays.length - 1 || !transientRenameErrors.has(error?.code)) {
					await checkDestination();
					throw error;
				}
			}
		}
		// Keep ownership of this newly published directory until the DSH catalog confirms it.
		temporary = target;
		const installed = await confirm({ name, path: join(target, MANIFEST) });
		temporary = undefined;
		return installed;
	} finally {
		try {
			if (temporary) {
				const canonical = await realpath(temporary).catch((error) => {
					if (error.code === 'ENOENT') return null;
					throw error;
				});
				if (canonical !== null && relative(temporary, canonical) === '') {
					await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
				}
			}
		} finally {
			imports.delete(target);
		}
	}
}
