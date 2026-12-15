import fs from 'node:fs';
import path from 'node:path';

export class FleetStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.fleets = [];
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.fleets = [];
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.fleets = parsed.filter((item) => item && typeof item.id === 'string');
      } else {
        this.fleets = [];
      }
    } catch {
      this.fleets = [];
    }
  }

  _persist() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.fleets, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // windows ignores POSIX chmod
    }
  }

  list() {
    return this.fleets.map((f) => structuredClone(f));
  }

  get(id) {
    const found = this.fleets.find((f) => f.id === id);
    return found ? structuredClone(found) : null;
  }

  save(fleet) {
    if (!fleet || typeof fleet.id !== 'string' || !fleet.id) {
      throw new Error('Fleet must have a non-empty id');
    }
    const copy = structuredClone(fleet);
    const idx = this.fleets.findIndex((f) => f.id === copy.id);
    if (idx >= 0) {
      this.fleets[idx] = copy;
    } else {
      this.fleets.unshift(copy);
    }
    if (this.fleets.length > 100) {
      this.fleets = this.fleets.slice(0, 100);
    }
    this._persist();
    return structuredClone(copy);
  }

  setSynthesizer(fleetId, conversationId) {
    const found = this.fleets.find((f) => f.id === fleetId);
    if (!found) return null;
    found.synthesizerConversationId = conversationId;
    found.updatedAt = new Date().toISOString();
    this._persist();
    return structuredClone(found);
  }

  remove(fleetId) {
    const before = this.fleets.length;
    this.fleets = this.fleets.filter((f) => f.id !== fleetId);
    if (this.fleets.length === before) return false;
    this._persist();
    return true;
  }
}
