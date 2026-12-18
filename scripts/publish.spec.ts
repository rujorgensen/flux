/*
 * CI publishes every npm package in packages/. flux-lite was not in publish.yml, so its first release needed a
 * manual publish.
 */
import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname } from 'node:path';

const root: string = `${import.meta.dir}/..`;
const read = (path: string): string => readFileSync(`${root}/${path}`, 'utf8');

const packages: { project_name: string; package_dir: string; }[] = Array.from(new Glob('packages/**/project.json').scanSync({ cwd: root }))
	.filter((path: string): boolean => !path.includes('node_modules'))
	.map((path: string): { path: string; project: { name: string; tags?: string[]; }; } => ({ path: path, project: JSON.parse(read(path)) }))
	.filter((p): boolean => (p.project.tags ?? []).includes('type:npm-package'))
	.map((p): { project_name: string; package_dir: string; } => ({ project_name: p.project.name, package_dir: dirname(p.path) }));

test('the publish workflow has an entry for every npm package', () => {
	const matrix: { project_name: string; package_dir: string; }[] = Bun.YAML.parse(read('.github/workflows/publish.yml')).jobs.release.strategy.matrix.include;

	expect(packages.map((p): string => p.project_name)).toContain('persistica-flux-lite');
	packages.forEach((p): void => expect(matrix).toContainEqual(expect.objectContaining(p)));
});

// The esbuild targets leave npm packages external. An import the package.json does not declare resolves inside this
// workspace, but fails for a consumer that installs the package alone (FLUX-81).
test('every npm package declares the packages its build imports', async () => {
	const transpiler: Bun.Transpiler = new Bun.Transpiler({ loader: 'js' });

	for (const p of packages) {
		const build: { main?: string; additionalEntryPoints?: string[]; } = JSON.parse(read(`${p.package_dir}/project.json`)).targets.build?.options ?? {};
		if (!build.main) {
			continue;
		}

		const result: Bun.BuildOutput = await Bun.build({
			entrypoints: [build.main, ...(build.additionalEntryPoints ?? [])].map((path: string): string => `${root}/${path}`),
			packages: 'external',
			target: 'bun',
			format: 'esm',
		});
		const imports: Set<string> = new Set<string>();
		for (const output of result.outputs) {
			transpiler
				.scanImports(await output.text())
				.forEach((i: Bun.Import): void => {
					imports.add(i.path);
				});
		}

		const manifest: { dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; } = JSON.parse(read(`${p.package_dir}/package.json`));
		const declared: string[] = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
		const undeclared: string[] = Array.from(imports)
			.filter((path: string): boolean => !isBuiltin(path))
			.map((path: string): string => path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/'))
			.filter((name: string): boolean => !declared.includes(name));

		expect({ package: p.package_dir, undeclared: undeclared }).toEqual({ package: p.package_dir, undeclared: [] });
	}
});
