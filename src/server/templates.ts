import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PersonaTemplate, PersonaTemplateSelection } from '../contracts.js';

type TemplateRow = Omit<PersonaTemplate, keyof PersonaTemplateSelection> & { persona_ids: string; model_ids: string | null };
const columns = 'id, name, persona_ids, model_ids, revision';

function template(row: unknown): PersonaTemplate | undefined {
  if (!row) return;
  const { id, name, persona_ids, model_ids, revision } = row as TemplateRow;
  const saved = { id, name, personaIds: JSON.parse(persona_ids), revision };
  if (!model_ids) return saved;
  const choices = JSON.parse(model_ids);
  return { ...saved, ...(Object.hasOwn(choices, 'modelIds') ? choices : { modelIds: choices }) };
}

function selectionValues({ personaIds, modelIds, modelOptionIds, observationModel }: PersonaTemplateSelection) {
  return [JSON.stringify(personaIds), modelIds ? JSON.stringify({ modelIds, modelOptionIds, observationModel }) : null];
}

export class PersonaTemplates {
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS persona_templates (' +
      ' id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,' +
      ' persona_ids TEXT NOT NULL, model_ids TEXT, revision INTEGER NOT NULL DEFAULT 1' +
      ');',
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('persona_templates') WHERE name = 'model_ids'").get()) {
        db.exec('ALTER TABLE persona_templates ADD COLUMN model_ids TEXT');
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  list() {
    return this.db.prepare('SELECT ' + columns + ' FROM persona_templates ORDER BY name_key').all()
      .map(row => template(row)!);
  }

  get(id: string) {
    return template(this.db.prepare('SELECT ' + columns + ' FROM persona_templates WHERE id = ?').get(id));
  }

  create(name: string, selection: PersonaTemplateSelection) {
    const key = name.toLowerCase().normalize('NFC');
    const saved = template(this.db.prepare(
      'INSERT INTO persona_templates (id, name, name_key, persona_ids, model_ids) VALUES (?, ?, ?, ?, ?)' +
      ' ON CONFLICT (name_key) DO NOTHING RETURNING ' + columns,
    ).get(randomUUID(), name, key, ...selectionValues(selection)));
    if (saved) return { saved };
    const conflict = template(this.db.prepare('SELECT ' + columns + ' FROM persona_templates WHERE name_key = ?').get(key));
    return { conflict };
  }

  overwrite(id: string, revision: number, selection: PersonaTemplateSelection) {
    return template(this.db.prepare(
      'UPDATE persona_templates SET persona_ids = ?, model_ids = ?, revision = revision + 1' +
      ' WHERE id = ? AND revision = ? RETURNING ' + columns,
    ).get(...selectionValues(selection), id, revision));
  }

  remove(id: string, revision: number) {
    return Boolean(this.db.prepare('DELETE FROM persona_templates WHERE id = ? AND revision = ?').run(id, revision).changes);
  }
}
