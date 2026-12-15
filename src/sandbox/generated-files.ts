import { InMemoryFs, MountableFs } from 'just-bash';

function readOnly(): never {
    throw new Error('EROFS: read-only file system');
}

class GeneratedFiles extends InMemoryFs {
    override async writeFile() {
        readOnly();
    }
    override writeFileSync() {
        readOnly();
    }
    override async appendFile() {
        readOnly();
    }
    override async mkdir() {
        readOnly();
    }
    override mkdirSync() {
        readOnly();
    }
    override async createExclusive() {
        readOnly();
    }
    override async rm() {
        readOnly();
    }
    override async cp() {
        readOnly();
    }
    override async mv() {
        readOnly();
    }
    override async chmod() {
        readOnly();
    }
    override async symlink() {
        readOnly();
    }
    override async link() {
        readOnly();
    }
    override async utimes() {
        readOnly();
    }
}

export class GroupMounts extends MountableFs {
    override async mv(src: string, dest: string): Promise<void> {
        const path = this.resolvePath('/', src);
        if (path === '/group' || path.startsWith('/group/')) readOnly();
        await super.mv(src, dest);
    }
}

export function generatedFiles(readReport: () => Promise<string>): GeneratedFiles {
    const fs = new GeneratedFiles();
    let report: Promise<string> | undefined;
    fs.writeFileLazy('/members-generated.md', () => (report ??= readReport()));
    return fs;
}
