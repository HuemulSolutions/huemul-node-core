/* eslint max-len: ["error", { "code": 400 }] */
//version 1.2.0 2026-12-08 SRODRIGUEZ - tipos de extensión (pgvector): el diff los reconoce por udt_name en vez de verlos como USER-DEFINED
//version 1.1.0 2026-10-23 SRODRIGUEZ - defaults: el diff pone el default declarado a las columnas que existen sin default (SET DEFAULT) y el CREATE da a las NOT NULL el mismo default que el ADD COLUMN
//version 1.0.3 2026-08-16 SRODRIGUEZ - bucket narrowing: los cambios que reducen capacidad no se aplican sin applyNarrowingChanges
//version 1.0.2 2026-08-03 SRODRIGUEZ - escape de identificadores y literales + validación de identificadores y tipos
//version 1.0.1 2026-08-03 SRODRIGUEZ - defaults por expresión SQL + validación de defaults
//version 1.0.0 2026-07-16 SRODRIGUEZ - motor de sincronización de esquema (diff modelo vs BD real) + generación de ALTER/CREATE, puro (sin dependencia de knex/pg)
import { dataTypeToPostgres } from "./gen-postgres-base";
import { IHuemulColumnDef } from "./interfaces/interface-huemul-column-def";

/**
 * Fila normalizada de information_schema.columns (una columna real en la BD).
 */
export interface ISchemaColumn {
  columnName: string,
  dataType: string,
  /**
   * nombre interno del tipo (information_schema.udt_name). Es lo que identifica a los tipos de
   * extensión como pgvector, que en data_type aparecen todos como "USER-DEFINED".
   */
  udtName?: string | null,
  characterMaximumLength: number | null,
  numericPrecision: number | null,
  numericScale: number | null,
  isNullable: boolean,
  /** default actual de la columna (information_schema.column_default); null si no tiene */
  columnDefault?: string | null,
}

/**
 * Representación canónica de un tipo PostgreSQL, comparable entre el tipo esperado
 * (derivado del modelo vía dataTypeToPostgres) y el tipo real (information_schema).
 */
export interface ICanonicalType {
  base: string,
  length?: number,
  precision?: number,
  scale?: number,
}

/**
 * Diferencia detectada en una columna al comparar modelo vs BD real.
 * kind: 'add' = falta en la BD; 'alter' = existe pero difiere el tipo; 'extra' = está en la BD pero no en el modelo.
 */
export interface IColumnDiff {
  columnName: string,
  kind: "add" | "alter" | "extra",
  expectedType?: string,
  actualType?: string,
  allowNull?: boolean,
  /** true si el cambio reduce la capacidad de la columna y por lo tanto puede truncar datos (ver isNarrowingChange) */
  isNarrowing?: boolean,
}

/**
 * Resultado del diff de una tabla (sin ejecutar nada).
 */
export interface ITableSchemaDiff {
  tableName: string,
  tableMissing: boolean,
  toAdd: IHuemulColumnDef[],
  toAlter: IColumnDiff[],
  /** columnas que existen sin default y el modelo declara uno (defaultValue o defaultSql) */
  toSetDefault: IHuemulColumnDef[],
  extra: string[],
}

/**
 * Resultado de sincronizar una tabla (evaluación o aplicación).
 * En modo evaluación (applyChanges=false), added/typeChanged listan lo que se haría y sql[] las sentencias sugeridas.
 * En modo aplicación (applyChanges=true), added/typeChanged listan lo efectivamente aplicado y errors[] los fallos.
 */
export interface ITableSyncResult {
  tableName: string,
  tableMissing: boolean,
  added: string[],
  typeChanged: string[],
  /**
   * Cambios de tipo que REDUCEN la capacidad de la columna. Se reportan siempre y no se ejecutan
   * salvo que se pida applyNarrowingChanges: true. Van en su propio bucket para que no se confundan
   * con los cambios de tipo aplicables ni parezcan trabajo realizado.
   */
  narrowing: string[],
  /** columnas a las que se les puso el default declarado en el modelo (SET DEFAULT). Vacio si applyDefaults es false. */
  defaultsSet: string[],
  extra: string[],
  /** FK creadas o recreadas en esta corrida. Vacio si applyForeignKeys no esta activo. */
  foreignKeys: string[],
  errors: string[],
  sql: string[],
}

/**
 * Módulo a sincronizar: metadata de columnas + nombre de tabla.
 */
export interface ISyncModule {
  columnsInfo: IHuemulColumnDef[],
  tableName: string,
}

/**
 * Opciones de sincronización.
 * applyChanges: false (default) solo evalúa/reporta; true ejecuta los cambios vía el runner.
 * applyTypeChanges: true (default) incluye los ALTER COLUMN ... TYPE; false los omite (solo agrega columnas faltantes).
 */
export interface ISchemaSyncOptions {
  applyChanges?: boolean,
  applyTypeChanges?: boolean,
  /**
   * false (default): los cambios que reducen la capacidad de una columna se reportan en `narrowing`
   * y NO se ejecutan, ni siquiera con applyTypeChanges: true.
   * true: se ejecutan, aceptando explícitamente que PostgreSQL truncará los datos que no quepan.
   */
  applyNarrowingChanges?: boolean,
  /**
   * false (default): las FK no se reconcilian. Solo las tablas creadas de cero nacen con sus FK.
   * true: se crean las FK declaradas que falten y se recrean las que existan con otra accion de
   * borrado. Es opt-in porque crear una FK sobre datos que la violan falla, y una base con historia
   * puede tener filas huerfanas que nadie ha mirado en anios.
   */
  applyForeignKeys?: boolean,
  /**
   * true (default): a una columna que existe sin default se le pone el que declara el modelo
   * (`ALTER COLUMN ... SET DEFAULT`). No toca las filas ni la nulabilidad: solo lo que la base pone
   * cuando un INSERT omite la columna. Una columna que ya tiene un default (aunque distinto) no se toca.
   * false: no se revisan los defaults.
   */
  applyDefaults?: boolean,
}

/**
 * Ejecutor de SQL inyectado por el consumidor. Para SELECT devuelve las filas; para DDL puede devolver [].
 * Ej. en el app: (sql) => (await dbConnection.raw(sql)).rows ?? []
 */
export type SqlRunner = (sql: string) => Promise<Record<string, unknown>[]>;

/**
 * true si el pkType corresponde a una PK (manual o autoincremental).
 * @param {string} pkType
 * @return {boolean}
 */
function isPk(pkType: string): boolean {
  return pkType === "autoIncPK" || pkType === "manualPK";
}

/**
 * Cita un identificador PostgreSQL (tabla/columna) duplicando las comillas dobles internas, que es
 * la forma en que PG escapa `"` dentro de un identificador citado. Elimina NUL, que PG no acepta en
 * ningún caso. Es defensa en profundidad: `validateIdentifier` además reporta estos casos como
 * metadata inválida. No lanza, para no romper el contrato "no lanza" de `syncTableSchema`.
 * @param {string} name
 * @return {string} el identificador citado, listo para interpolar
 */
export function quoteIdent(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = String(name ?? "").replace(/\0/g, "");
  return `"${clean.replace(/"/g, "\"\"")}"`;
}

/**
 * Escapa un valor para usarlo como literal de string SQL, duplicando las comillas simples. Es el
 * escape correcto y completo con `standard_conforming_strings = on` (default en PostgreSQL desde 9.1),
 * donde el backslash no tiene significado especial. Devuelve el contenido SIN las comillas externas.
 * @param {string} value
 * @return {string}
 */
export function escapeSqlLiteral(value: string): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? "").replace(/\0/g, "").replace(/'/g, "''");
}

/**
 * Normaliza sinónimos de tipos PostgreSQL a una base canónica (la misma que reporta information_schema.data_type).
 * @param {string} base
 * @return {string}
 */
function normalizeBase(base: string): string {
  switch (base) {
    case "varchar":
    case "character varying": return "character varying";
    case "char":
    case "character": return "character";
    case "int":
    case "int4":
    case "integer": return "integer";
    case "int8":
    case "bigint": return "bigint";
    case "int2":
    case "smallint": return "smallint";
    case "numeric":
    case "decimal": return "numeric";
    case "bool":
    case "boolean": return "boolean";
    case "timestamptz":
    case "timestamp with time zone": return "timestamp with time zone";
    case "timestamp":
    case "timestamp without time zone": return "timestamp without time zone";
    case "timetz":
    case "time with time zone": return "time with time zone";
    case "time":
    case "time without time zone": return "time without time zone";
    default: return base;
  }
}

/**
 * Parsea la salida de dataTypeToPostgres (ej. "varchar(120)", "NUMERIC(19, 4)", "INT", "TimeStamp", "jsonb")
 * a una forma canónica comparable. Tolerante a mayúsculas/espacios.
 * @param {string} typeStr
 * @return {ICanonicalType}
 */
export function parsePostgresType(typeStr: string): ICanonicalType {
  const raw = (typeStr ?? "").trim();
  const match = raw.match(/^([A-Za-z0-9_ ]+?)\s*(?:\(([^)]*)\))?$/);
  const base = normalizeBase((match ? match[1] : raw).trim().toLowerCase());
  const argsStr = match && match[2] ? match[2] : "";
  const args = argsStr.split(",").map((s) => s.trim()).filter((s) => s.length > 0);

  const result: ICanonicalType = {base};
  if (base === "character varying" && args.length >= 1) {
    const len = parseInt(args[0], 10);
    if (!Number.isNaN(len)) result.length = len;
  } else if (base === "numeric" && args.length >= 1) {
    const prec = parseInt(args[0], 10);
    if (!Number.isNaN(prec)) result.precision = prec;
    result.scale = args.length >= 2 ? (parseInt(args[1], 10) || 0) : 0;
  }
  return result;
}

/**
 * Tipo PostgreSQL esperado para una columna del modelo (misma regla que usa el CREATE TABLE).
 * @param {IHuemulColumnDef} col
 * @return {string}
 */
export function columnPostgresType(col: IHuemulColumnDef): string {
  return dataTypeToPostgres(col.columnType, col.columnLength, col.columnPrecision, isPk(col.pkType));
}

/**
 * Forma canónica del tipo esperado de una columna del modelo.
 * @param {IHuemulColumnDef} col
 * @return {ICanonicalType}
 */
export function canonicalFromColumnDef(col: IHuemulColumnDef): ICanonicalType {
  return parsePostgresType(columnPostgresType(col));
}

/**
 * Forma canónica del tipo real de una columna leída de information_schema.
 * @param {ISchemaColumn} row
 * @return {ICanonicalType}
 */
export function canonicalFromInformationSchema(row: ISchemaColumn): ICanonicalType {
  const dataType = (row.dataType ?? "").trim().toLowerCase();
  const udtName = (row.udtName ?? "").trim().toLowerCase();
  // Un tipo de extensión (pgvector) se reporta como "USER-DEFINED": su nombre real viene en udt_name.
  // La dimensión de un vector no está en information_schema, así que solo se compara el tipo base.
  const base = normalizeBase(dataType === "user-defined" && udtName.length > 0 ? udtName : dataType);
  const result: ICanonicalType = {base};
  if (base === "character varying" && row.characterMaximumLength != null) {
    result.length = row.characterMaximumLength;
  } else if (base === "numeric" && row.numericPrecision != null) {
    result.precision = row.numericPrecision;
    result.scale = row.numericScale ?? 0;
  }
  return result;
}

/**
 * true si ambos tipos canónicos son equivalentes.
 * character varying compara longitud; numeric compara precisión+escala; el resto basta con la base.
 * @param {ICanonicalType} a
 * @param {ICanonicalType} b
 * @return {boolean}
 */
export function typesMatch(a: ICanonicalType, b: ICanonicalType): boolean {
  if (a.base !== b.base) return false;
  if (a.base === "character varying") return (a.length ?? null) === (b.length ?? null);
  if (a.base === "numeric") return (a.precision ?? null) === (b.precision ?? null) && (a.scale ?? 0) === (b.scale ?? 0);
  return true;
}

/**
 * true si pasar de `actual` a `expected` REDUCE la capacidad de la columna, es decir, si el tipo
 * destino puede almacenar estrictamente menos que el actual.
 *
 * Importa porque `buildAlterColumnTypeSql` emite un cast explícito (`USING c::varchar(n)`) y en
 * PostgreSQL un cast explícito a varchar(n) TRUNCA en silencio en vez de fallar: una reducción
 * aplicada por descuido destruye datos sin dejar rastro.
 *
 * @param {ICanonicalType} expected tipo derivado del modelo
 * @param {ICanonicalType} actual tipo real en la base de datos
 * @return {boolean}
 */
export function isNarrowingChange(expected: ICanonicalType, actual: ICanonicalType): boolean {
  // text no tiene límite: pasar a varchar(n) acota lo que ya se puede guardar
  if (actual.base === "text" && expected.base === "character varying") return true;

  if (actual.base === "character varying" && expected.base === "character varying") {
    // una longitud ausente en information_schema significa varchar sin límite (equivalente a text)
    if (actual.length === undefined) return expected.length !== undefined;
    if (expected.length === undefined) return false;
    return expected.length < actual.length;
  }

  if (actual.base === "numeric" && expected.base === "numeric") {
    const actualPrecision = actual.precision ?? 0;
    const expectedPrecision = expected.precision ?? 0;
    const actualScale = actual.scale ?? 0;
    const expectedScale = expected.scale ?? 0;
    // menos dígitos totales desborda; menos decimales redondea. Ambos pierden información
    return expectedPrecision < actualPrecision || expectedScale < actualScale;
  }

  return false;
}

/**
 * SQL de introspección: columnas reales de una tabla (esquema public). Alias en camelCase para mapear a ISchemaColumn.
 * El tableName va escapado como literal: sin eso, un `'` en el nombre cierra el literal y — como el
 * runner suele ser `raw()`, que acepta múltiples sentencias separadas por `;` — habilita ejecución
 * arbitraria. Los identificadores son case-sensitive.
 * @param {string} tableName
 * @return {string}
 */
export function informationSchemaColumnsSql(tableName: string): string {
  return `SELECT column_name AS "columnName", data_type AS "dataType", udt_name AS "udtName", ` +
    `character_maximum_length AS "characterMaximumLength", numeric_precision AS "numericPrecision", ` +
    `numeric_scale AS "numericScale", is_nullable AS "isNullable", column_default AS "columnDefault" ` +
    `FROM information_schema.columns ` +
    `WHERE table_name = '${escapeSqlLiteral(tableName)}' AND table_schema = 'public'`;
}

/**
 * Convierte un valor a number o null.
 * @param {unknown} v
 * @return {number | null}
 */
function numOrNull(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : parseInt(String(v), 10);
  return Number.isNaN(n) ? null : n;
}

/**
 * Normaliza una fila cruda del runner a ISchemaColumn (acepta claves camelCase o snake_case).
 * @param {Record<string, unknown>} row
 * @return {ISchemaColumn}
 */
export function toSchemaColumn(row: Record<string, unknown>): ISchemaColumn {
  const get = (a: string, b: string): unknown => (row[a] !== undefined ? row[a] : row[b]);
  const nullable = get("isNullable", "is_nullable");
  const columnDefault = get("columnDefault", "column_default");
  const udtName = get("udtName", "udt_name");
  return {
    columnName: String(get("columnName", "column_name") ?? ""),
    dataType: String(get("dataType", "data_type") ?? ""),
    // solo se agrega si el runner lo trae: una fila sin udt_name queda igual que antes
    ...(udtName == null ? {} : {udtName: String(udtName)}),
    characterMaximumLength: numOrNull(get("characterMaximumLength", "character_maximum_length")),
    numericPrecision: numOrNull(get("numericPrecision", "numeric_precision")),
    numericScale: numOrNull(get("numericScale", "numeric_scale")),
    isNullable: typeof nullable === "boolean" ? nullable : String(nullable).toUpperCase() === "YES",
    columnDefault: columnDefault == null ? null : String(columnDefault),
  };
}

/**
 * true si el texto trae contenido.
 * @param {string | null | undefined} v
 * @return {boolean}
 */
function isNotEmptyText(v: string | null | undefined): boolean {
  return v != null && String(v).trim().length > 0;
}

/**
 * Descripción legible del tipo real de una columna (para el reporte).
 * @param {ISchemaColumn} row
 * @return {string}
 */
function describeActual(row: ISchemaColumn): string {
  if ((row.dataType ?? "").toUpperCase() === "USER-DEFINED" && isNotEmptyText(row.udtName)) return String(row.udtName);
  if (row.characterMaximumLength != null) return `${row.dataType}(${row.characterMaximumLength})`;
  if (row.numericPrecision != null) return `${row.dataType}(${row.numericPrecision},${row.numericScale ?? 0})`;
  return row.dataType;
}

/**
 * Expresión SQL por defecto declarada en el modelo (`defaultSql`), ya normalizada, o "" si no hay.
 * @param {IHuemulColumnDef} col
 * @return {string}
 */
function modelDefaultSql(col: IHuemulColumnDef): string {
  return (col.defaultSql ?? "").trim();
}

/**
 * true si la columna declara un valor literal por defecto. Compara con `!= null` (no truthiness)
 * para que `false` y `0` cuenten como defaults declarados; `null` se tolera en runtime como
 * "sin default" para metadata que venga de JSON/BD, aunque el tipo ya no lo admite.
 * @param {IHuemulColumnDef} col
 * @return {boolean}
 */
function hasModelDefaultValue(col: IHuemulColumnDef): boolean {
  return col.defaultValue != null;
}

/**
 * true si la columna declara un default en el modelo, sea literal (`defaultValue`) o expresión (`defaultSql`).
 * @param {IHuemulColumnDef} col
 * @return {boolean}
 */
function hasModelDefault(col: IHuemulColumnDef): boolean {
  return modelDefaultSql(col).length > 0 || hasModelDefaultValue(col);
}

/**
 * Fragmento SQL del valor por defecto de una columna, en orden de precedencia:
 * 1) `defaultSql` (expresión cruda, sin escapar, ej. `now()`); 2) `defaultValue` (literal escapado);
 * 3) fallback por `columnType`, para que un `ADD COLUMN ... NOT NULL` nunca falle sobre tablas con filas existentes.
 * @param {IHuemulColumnDef} col
 * @return {string}
 */
export function sqlDefaultLiteral(col: IHuemulColumnDef): string {
  const type = (col.columnType ?? "").toLowerCase();
  const expr = modelDefaultSql(col);
  if (expr.length > 0) return expr;
  if (hasModelDefaultValue(col)) {
    const v = col.defaultValue as string | number | boolean;
    if (typeof v === "number") return String(v);
    if (typeof v === "boolean") return v ? "true" : "false";
    const escaped = `'${escapeSqlLiteral(String(v))}'`;
    return type === "jsonb" ? `${escaped}::jsonb` : escaped;
  }
  // fallback por tipo
  if (type === "number") return "0";
  if (type === "boolean") return "false";
  if (type === "jsonb") return "'{}'::jsonb";
  return "''";
}

/**
 * Valida que el default declarado en el modelo sea coherente con `columnType`, para detectar en modo
 * evaluación lo que de otro modo fallaría recién al ejecutar el DDL. No valida el contenido de
 * `defaultSql` (es SQL crudo por diseño), solo que no venga en blanco.
 * @param {IHuemulColumnDef} col
 * @return {string | null} mensaje del problema, o null si el default es válido (o si no hay default)
 */
export function validateColumnDefault(col: IHuemulColumnDef): string | null {
  const name = col.columnName;
  const hasSql = (col.defaultSql ?? "").length > 0;
  if (hasSql && modelDefaultSql(col).length === 0) {
    return `${name}: defaultSql está en blanco (usar undefined si no hay default)`;
  }
  if (hasSql && hasModelDefaultValue(col)) {
    return `${name}: declara defaultSql y defaultValue a la vez (son excluyentes; defaultSql tendría precedencia y defaultValue se descartaría)`;
  }
  if (!hasModelDefaultValue(col)) return null;

  const type = (col.columnType ?? "").toLowerCase();
  const v = col.defaultValue as string | number | boolean;

  if (type === "number") {
    const ok = typeof v === "number" ? Number.isFinite(v) : (typeof v === "string" && v.trim().length > 0 && Number.isFinite(Number(v)));
    return ok ? null : `${name}: defaultValue ${JSON.stringify(v)} no es numérico y la columna es number`;
  }
  if (type === "boolean") {
    const ok = typeof v === "boolean" || (typeof v === "string" && ["true", "false"].includes(v.toLowerCase()));
    return ok ? null : `${name}: defaultValue ${JSON.stringify(v)} no es booleano y la columna es boolean`;
  }
  if (type === "jsonb") {
    if (typeof v !== "string") return `${name}: defaultValue de una columna jsonb debe ser un string con JSON válido`;
    try {
      JSON.parse(v);
    } catch {
      return `${name}: defaultValue no es JSON válido y la columna es jsonb`;
    }
    return null;
  }
  // columnas respaldadas por varchar(N): string, Date, picker, color, file/image
  const maxLength = parsePostgresType(columnPostgresType(col)).length;
  if (maxLength !== undefined && typeof v === "string" && v.length > maxLength) {
    return `${name}: defaultValue de largo ${v.length} excede el varchar(${maxLength}) de la columna`;
  }
  return null;
}

/**
 * Corre `validateColumnDefault` sobre un modelo completo. Permite al consumidor lintear su metadata
 * al arrancar, sin conexión a BD.
 * @param {IHuemulColumnDef[]} columnsInfo
 * @return {string[]} mensajes de los defaults inválidos (vacío si todos son válidos)
 */
export function validateColumnDefaults(columnsInfo: IHuemulColumnDef[]): string[] {
  return columnsInfo.map(validateColumnDefault).filter((e): e is string => e !== null);
}

/**
 * Forma que debe tener un tipo PostgreSQL para ser interpolado en el DDL: nombre (con calificador de
 * esquema opcional), argumentos numéricos opcionales `(n)` / `(n,m)` y sufijo de array opcional `[]`.
 * Deja fuera `;`, comillas, `--` y paréntesis con contenido no numérico, que es por donde entraría
 * una inyección vía `columnType` — `dataTypeToPostgres` devuelve crudo todo tipo que no reconoce.
 */
const SAFE_TYPE_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?[A-Za-z][A-Za-z0-9_ ]*(?:\(\s*\d+\s*(?:,\s*\d+\s*)?\))?(?:\[\])?$/;

/** Largo máximo de un identificador en PostgreSQL (NAMEDATALEN - 1). Más allá, PG trunca en silencio. */
const MAX_IDENT_BYTES = 63;

/**
 * true si el texto trae algún carácter de control (incluye NUL y DEL). Se comprueba por charCode y no
 * con un rango en regex, para no dejar bytes invisibles en el fuente.
 * @param {string} text
 * @return {boolean}
 */
function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Valida un identificador (tabla o columna) antes de interpolarlo. `quoteIdent` ya escapa, esto
 * reporta la metadata inválida además de detectar el truncado silencioso de PG, que en un diff se
 * manifiesta como una columna que "falta" en cada corrida y nunca termina de crearse.
 * @param {string} name
 * @param {string} what descripción para el mensaje, ej. "columnName"
 * @return {string | null}
 */
export function validateIdentifier(name: string, what: string): string | null {
  const raw = String(name ?? "");
  if (raw.trim().length === 0) return `${what} está vacío`;
  if (raw.includes("\"")) return `${what} ${JSON.stringify(raw)} contiene comillas dobles`;
  // `'` y `;` van escapados igual, pero en metadata de modelo nunca son legítimos: se reportan
  if (/['`;]/.test(raw)) return `${what} ${JSON.stringify(raw)} contiene comillas o punto y coma`;
  // cubre también el NUL que `quoteIdent` elimina
  if (hasControlChar(raw)) return `${what} ${JSON.stringify(raw)} contiene caracteres de control`;
  const bytes = new TextEncoder().encode(raw).length;
  if (bytes > MAX_IDENT_BYTES) return `${what} ${JSON.stringify(raw)} excede los ${MAX_IDENT_BYTES} bytes que admite PostgreSQL (lo truncaría en silencio)`;
  return null;
}

/**
 * Valida que el tipo PostgreSQL derivado de la columna sea interpolable sin riesgo. Como
 * `dataTypeToPostgres` devuelve el `columnType` crudo cuando no lo reconoce, esto es lo que evita que
 * un columnType arbitrario llegue al DDL; de paso caza columnType mal escritos.
 * @param {IHuemulColumnDef} col
 * @return {string | null}
 */
export function validateColumnType(col: IHuemulColumnDef): string | null {
  const type = columnPostgresType(col);
  if (!SAFE_TYPE_PATTERN.test(type)) {
    return `${col.columnName}: el tipo generado ${JSON.stringify(type)} no tiene una forma válida (columnType ${JSON.stringify(col.columnType)})`;
  }
  return null;
}

/**
 * Valida una columna completa: identificador, tipo, default y — si declara FK — los identificadores
 * de la tabla/columna referenciada.
 * @param {IHuemulColumnDef} col
 * @return {string[]} mensajes de los problemas (vacío si la columna es válida)
 */
export function validateColumn(col: IHuemulColumnDef): string[] {
  const errors: string[] = [];
  const identError = validateIdentifier(col.columnName, "columnName");
  if (identError !== null) errors.push(identError);
  const typeError = validateColumnType(col);
  if (typeError !== null) errors.push(typeError);
  const defaultError = validateColumnDefault(col);
  if (defaultError !== null) errors.push(defaultError);
  if ((col.PKModuleName ?? "").length > 0) {
    const fkTable = validateIdentifier(col.PKModuleName ?? "", `${col.columnName}: PKModuleName`);
    if (fkTable !== null) errors.push(fkTable);
    const fkColumn = validateIdentifier(col.PKModuleNameId ?? "", `${col.columnName}: PKModuleNameId`);
    if (fkColumn !== null) errors.push(fkColumn);
    errors.push(...validateColumnFk(col));
  } else if ((col.fkOnDelete ?? "").length > 0) {
    errors.push(`${col.columnName}: declara fkOnDelete pero no es FK (falta PKModuleName)`);
  }
  return errors;
}

/**
 * Valida la accion de borrado declarada por una columna FK.
 *
 * `SET NULL` sobre una columna NOT NULL es el caso que importa: PostgreSQL deja declararlo y recien
 * falla al borrar la fila referenciada, con la tabla ya en produccion.
 *
 * @param {IHuemulColumnDef} col
 * @return {string[]}
 */
export function validateColumnFk(col: IHuemulColumnDef): string[] {
  const declarada = (col.fkOnDelete ?? "").toString().trim();
  if (declarada.length === 0) return [];

  const errors: string[] = [];
  if (!(FK_ON_DELETE_ACTIONS as readonly string[]).includes(declarada.toUpperCase())) {
    errors.push(`${col.columnName}: fkOnDelete ${JSON.stringify(declarada)} no es una accion valida (${FK_ON_DELETE_ACTIONS.join(", ")})`);
  }
  if (declarada.toUpperCase() === "SET NULL" && col.allowNull !== true) {
    errors.push(`${col.columnName}: fkOnDelete "SET NULL" exige allowNull: true, si no PostgreSQL falla al borrar la fila referenciada`);
  }

  return errors;
}

/**
 * Valida el modelo completo antes de generar cualquier DDL: nombre de tabla + todas las columnas.
 * Pensado también para que el consumidor lintee su metadata al arrancar, sin conexión a BD.
 * @param {IHuemulColumnDef[]} columnsInfo
 * @param {string} tableName
 * @return {string[]} mensajes de los problemas (vacío si el modelo es válido)
 */
export function validateModel(columnsInfo: IHuemulColumnDef[], tableName: string): string[] {
  const errors: string[] = [];
  const tableError = validateIdentifier(tableName, "tableName");
  if (tableError !== null) errors.push(tableError);
  for (const col of columnsInfo) errors.push(...validateColumn(col));
  return errors;
}

/** Acciones de ON DELETE que acepta el modelo. */
export const FK_ON_DELETE_ACTIONS = ["CASCADE", "SET NULL", "RESTRICT", "NO ACTION"] as const;

/**
 * Accion de borrado declarada por la columna. Default CASCADE: es lo que hacian todas las FK antes
 * de que existiera `fkOnDelete`, asi que ningun modelo existente cambia de comportamiento.
 * @param {IHuemulColumnDef} col
 * @return {string}
 */
export function fkOnDeleteAction(col: IHuemulColumnDef): string {
  const declarada = (col.fkOnDelete ?? "").toString().trim().toUpperCase();
  if (declarada.length === 0) return "CASCADE";

  return (FK_ON_DELETE_ACTIONS as readonly string[]).includes(declarada) ? declarada : "CASCADE";
}

/**
 * Nombre del constraint, igual al que PostgreSQL autogenera al declarar la FK inline en el CREATE.
 * Usar el mismo nombre es lo que permite que la reconciliacion reconozca las FK ya existentes en
 * vez de duplicarlas.
 * @param {string} tableName
 * @param {string} columnName
 * @return {string}
 */
export function fkConstraintName(tableName: string, columnName: string): string {
  return `${tableName}_${columnName}_fkey`;
}

/**
 * FK declaradas en el modelo, con su accion de borrado.
 * @param {IHuemulColumnDef[]} columnsInfo
 * @param {string} tableName
 * @return {Array} una entrada por columna con PKModuleName
 */
export function modelForeignKeys(columnsInfo: IHuemulColumnDef[], tableName: string): {constraintName: string, columnName: string, refTable: string, refColumn: string, onDelete: string}[] {
  return columnsInfo
      .filter((c) => (c.PKModuleName ?? "").length > 0)
      .map((c) => ({
        constraintName: fkConstraintName(tableName, c.columnName),
        columnName: c.columnName,
        refTable: c.PKModuleName ?? "",
        refColumn: c.PKModuleNameId ?? "",
        onDelete: fkOnDeleteAction(c),
      }));
}

/**
 * FK reales de una tabla, con la accion de borrado que tienen hoy en la base.
 * @param {string} tableName
 * @return {string} SQL
 */
export function informationSchemaForeignKeysSql(tableName: string): string {
  return `SELECT tc.constraint_name AS "constraintName", kcu.column_name AS "columnName", ` +
    `ccu.table_name AS "refTable", ccu.column_name AS "refColumn", rc.delete_rule AS "deleteRule" ` +
    `FROM information_schema.table_constraints tc ` +
    `JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema ` +
    `JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema ` +
    `JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name AND rc.constraint_schema = tc.table_schema ` +
    `WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_name = '${escapeSqlLiteral(tableName)}' AND tc.table_schema = 'public'`;
}

/**
 * ALTER TABLE ... ADD CONSTRAINT de una FK declarada.
 * @param {string} tableName
 * @param {object} fk FK del modelo
 * @return {string}
 */
export function buildAddForeignKeySql(tableName: string, fk: {constraintName: string, columnName: string, refTable: string, refColumn: string, onDelete: string}): string {
  return `ALTER TABLE ${quoteIdent(tableName)} ADD CONSTRAINT ${quoteIdent(fk.constraintName)} ` +
    `FOREIGN KEY (${quoteIdent(fk.columnName)}) REFERENCES ${quoteIdent(fk.refTable)}(${quoteIdent(fk.refColumn)}) ON DELETE ${fk.onDelete};`;
}

/**
 * ALTER TABLE ... DROP CONSTRAINT IF EXISTS.
 * @param {string} tableName
 * @param {string} constraintName
 * @return {string}
 */
export function buildDropConstraintSql(tableName: string, constraintName: string): string {
  return `ALTER TABLE ${quoteIdent(tableName)} DROP CONSTRAINT IF EXISTS ${quoteIdent(constraintName)};`;
}

/** Tipos reales cuyo fallback de sqlDefaultLiteral ('' / 0 / false / '{}') es un valor valido. */
const TIPOS_CON_FALLBACK = new Set(["character varying", "text", "integer", "numeric", "boolean", "jsonb"]);

/**
 * true si el fallback por tipo de sqlDefaultLiteral es valido para la columna. Una fecha u hora
 * (timestamptz, time) no tiene fallback: '' no es un valor valido para esos tipos.
 * @param {IHuemulColumnDef} col
 * @return {boolean}
 */
function hasValidTypeFallback(col: IHuemulColumnDef): boolean {
  return TIPOS_CON_FALLBACK.has(parsePostgresType(columnPostgresType(col)).base);
}

/**
 * Fragmento de definición de una columna: "col" tipo [NOT NULL] [DEFAULT ...]. Reutilizado por el
 * CREATE TABLE. Emite el DEFAULT declarado en el modelo (`defaultValue` o `defaultSql`); una NOT NULL
 * que no es PK y no declara default recibe el fallback por tipo (como en ADD COLUMN) si el tipo tiene
 * uno valido: texto, numero, booleano o jsonb. Fechas y horas sin default declarado quedan sin DEFAULT.
 * @param {IHuemulColumnDef} col
 * @return {string}
 */
export function buildColumnDefSql(col: IHuemulColumnDef): string {
  const notNull = col.allowNull ? "" : " NOT NULL";
  // una NOT NULL (que no sea PK) nace con default, igual que en buildAddColumnSql: asi una base creada de
  // cero queda igual que una que recibio la columna despues, y un INSERT que la omite no falla. Solo con
  // fallback valido para el tipo: una fecha sin default declarado queda sin default, como antes
  const conDefault = hasModelDefault(col) || (!col.allowNull && !isPk(col.pkType) && hasValidTypeFallback(col));
  const def = conDefault ? ` DEFAULT ${sqlDefaultLiteral(col)}` : "";
  return `${quoteIdent(col.columnName)} ${columnPostgresType(col)}${notNull}${def}`;
}

/**
 * CREATE TABLE completo desde el modelo (columnas + PK + FK con la accion de `fkOnDelete`, CASCADE por
 * defecto). Usado cuando la tabla no existe.
 * @param {IHuemulColumnDef[]} columnsInfo
 * @param {string} tableName
 * @return {string}
 */
export function buildCreateTableSql(columnsInfo: IHuemulColumnDef[], tableName: string): string {
  const lines: string[] = columnsInfo.map(buildColumnDefSql);

  const pkCols = columnsInfo.filter((c) => isPk(c.pkType)).map((c) => quoteIdent(c.columnName));
  if (pkCols.length > 0) lines.push(`PRIMARY KEY (${pkCols.join(", ")})`);

  for (const c of columnsInfo.filter((e) => (e.PKModuleName ?? "").length > 0)) {
    lines.push(`FOREIGN KEY (${quoteIdent(c.columnName)}) REFERENCES ${quoteIdent(c.PKModuleName ?? "")}(${quoteIdent(c.PKModuleNameId ?? "")}) ON DELETE ${fkOnDeleteAction(c)}`);
  }

  return `CREATE TABLE ${quoteIdent(tableName)} (\n${lines.join(",\n")}\n);`;
}

/**
 * ALTER TABLE ... ADD COLUMN. Para columnas NOT NULL agrega `NOT NULL DEFAULT <valor>` (el default
 * rellena las filas existentes y se mantiene en la columna); el valor sale del modelo (`defaultValue`
 * literal o `defaultSql` como expresión) o de un fallback por tipo. Para columnas nullable emite
 * `DEFAULT` solo si está declarado en el modelo. No agrega el constraint FK (la reconciliación de FK
 * es responsabilidad de otro mecanismo).
 * @param {string} tableName
 * @param {IHuemulColumnDef} col
 * @return {string}
 */
export function buildAddColumnSql(tableName: string, col: IHuemulColumnDef): string {
  const base = `ALTER TABLE ${quoteIdent(tableName)} ADD COLUMN ${quoteIdent(col.columnName)} ${columnPostgresType(col)}`;
  if (!col.allowNull) {
    return `${base} NOT NULL DEFAULT ${sqlDefaultLiteral(col)}`;
  }
  if (hasModelDefault(col)) {
    return `${base} DEFAULT ${sqlDefaultLiteral(col)}`;
  }
  return base;
}

/**
 * ALTER TABLE ... ALTER COLUMN ... SET DEFAULT con el default declarado en el modelo.
 * @param {string} tableName
 * @param {IHuemulColumnDef} col
 * @return {string}
 */
export function buildSetDefaultSql(tableName: string, col: IHuemulColumnDef): string {
  return `ALTER TABLE ${quoteIdent(tableName)} ALTER COLUMN ${quoteIdent(col.columnName)} SET DEFAULT ${sqlDefaultLiteral(col)}`;
}

/**
 * ALTER TABLE ... ALTER COLUMN ... TYPE ... USING cast.
 * @param {string} tableName
 * @param {IHuemulColumnDef} col
 * @return {string}
 */
export function buildAlterColumnTypeSql(tableName: string, col: IHuemulColumnDef): string {
  const type = columnPostgresType(col);
  const ident = quoteIdent(col.columnName);
  return `ALTER TABLE ${quoteIdent(tableName)} ALTER COLUMN ${ident} TYPE ${type} USING ${ident}::${type}`;
}

/**
 * Compara el modelo (columnsInfo) contra las columnas reales y devuelve el diff (sin ejecutar nada).
 * @param {IHuemulColumnDef[]} columnsInfo
 * @param {ISchemaColumn[]} actualRows
 * @param {string} tableName
 * @return {ITableSchemaDiff}
 */
export function diffTableColumns(columnsInfo: IHuemulColumnDef[], actualRows: ISchemaColumn[], tableName: string): ITableSchemaDiff {
  const tableMissing = actualRows.length === 0;
  if (tableMissing) {
    return {tableName, tableMissing: true, toAdd: [], toAlter: [], toSetDefault: [], extra: []};
  }

  const actualMap = new Map<string, ISchemaColumn>();
  for (const r of actualRows) actualMap.set(r.columnName, r);

  const toAdd: IHuemulColumnDef[] = [];
  const toAlter: IColumnDiff[] = [];
  const toSetDefault: IHuemulColumnDef[] = [];
  const modelNames = new Set<string>();

  for (const col of columnsInfo) {
    modelNames.add(col.columnName);
    const actual = actualMap.get(col.columnName);
    if (actual === undefined) {
      toAdd.push(col);
      continue;
    }
    if (hasModelDefault(col) && (actual.columnDefault ?? null) === null) {
      toSetDefault.push(col);
    }
    const expected = canonicalFromColumnDef(col);
    const real = canonicalFromInformationSchema(actual);
    if (!typesMatch(expected, real)) {
      toAlter.push({
        columnName: col.columnName,
        kind: "alter",
        expectedType: columnPostgresType(col),
        actualType: describeActual(actual),
        allowNull: col.allowNull,
        isNarrowing: isNarrowingChange(expected, real),
      });
    }
  }

  const extra = actualRows.filter((r) => !modelNames.has(r.columnName)).map((r) => r.columnName);

  return {tableName, tableMissing: false, toAdd, toAlter, toSetDefault, extra};
}

/**
 * Sincroniza una tabla: introspección + diff + generación (y opcionalmente ejecución) de CREATE/ALTER.
 * No lanza: los errores se acumulan en el resultado.
 * @param {SqlRunner} run
 * @param {IHuemulColumnDef[]} columnsInfo
 * @param {string} tableName
 * @param {ISchemaSyncOptions} opts
 * @return {Promise<ITableSyncResult>}
 */
export async function syncTableSchema(run: SqlRunner, columnsInfo: IHuemulColumnDef[], tableName: string, opts?: ISchemaSyncOptions): Promise<ITableSyncResult> {
  const applyChanges = opts?.applyChanges ?? false;
  const applyTypeChanges = opts?.applyTypeChanges ?? true;
  const applyNarrowingChanges = opts?.applyNarrowingChanges ?? false;
  const applyForeignKeys = opts?.applyForeignKeys ?? false;
  const applyDefaults = opts?.applyDefaults ?? true;

  const result: ITableSyncResult = {tableName, tableMissing: false, added: [], typeChanged: [], narrowing: [], defaultsSet: [], extra: [], foreignKeys: [], errors: [], sql: []};

  // el tableName se valida antes de la introspección, que es la primera sentencia que lo interpola
  const tableError = validateIdentifier(tableName, "tableName");
  if (tableError !== null) {
    result.errors.push(`introspect ${tableName}: ${tableError}`);
    return result;
  }

  let actualRows: ISchemaColumn[];
  try {
    const rows = await run(informationSchemaColumnsSql(tableName));
    actualRows = rows.map(toSchemaColumn);
  } catch (error) {
    result.errors.push(`introspect ${tableName}: ${String(error)}`);
    return result;
  }

  const diff = diffTableColumns(columnsInfo, actualRows, tableName);
  result.tableMissing = diff.tableMissing;
  result.extra = diff.extra;

  if (diff.tableMissing) {
    // metadata inválida haría fallar el CREATE completo: se reporta y no se ofrece la sentencia
    const modelErrors = validateModel(columnsInfo, tableName);
    if (modelErrors.length > 0) {
      for (const message of modelErrors) result.errors.push(`create ${tableName}: ${message}`);
      return result;
    }
    const sql = buildCreateTableSql(columnsInfo, tableName);
    result.sql.push(sql);
    if (applyChanges) {
      try {
        await run(sql);
        result.added.push("(table created)");
      } catch (error) {
        result.errors.push(`create ${tableName}: ${String(error)}`);
      }
    } else {
      result.added.push("(table would be created)");
    }
    return result;
  }

  for (const col of diff.toAdd) {
    // sentencias independientes: la columna con metadata inválida se salta, las demás siguen
    const colErrors = validateColumn(col);
    if (colErrors.length > 0) {
      for (const message of colErrors) result.errors.push(`add ${tableName}.${col.columnName}: ${message}`);
      continue;
    }
    const sql = buildAddColumnSql(tableName, col);
    result.sql.push(sql);
    if (applyChanges) {
      try {
        await run(sql);
        result.added.push(col.columnName);
      } catch (error) {
        result.errors.push(`add ${tableName}.${col.columnName}: ${String(error)}`);
      }
    } else {
      result.added.push(col.columnName);
    }
  }

  for (const change of diff.toAlter) {
    // el chequeo de narrowing va ANTES que applyTypeChanges: una reducción de capacidad se reporta
    // siempre en su propio bucket, se haya pedido o no aplicar cambios de tipo. Así `typeChanged`
    // queda solo con las diferencias que sí se pueden aplicar sin perder datos.
    if (change.isNarrowing === true && !applyNarrowingChanges) {
      result.narrowing.push(`${change.columnName} (${change.actualType} -> ${change.expectedType}) [skipped: reduce capacidad, usar applyNarrowingChanges=true para aplicarlo aceptando truncamiento]`);
      continue;
    }
    if (!applyTypeChanges) {
      result.typeChanged.push(`${change.columnName} (${change.actualType} -> ${change.expectedType}) [skipped: applyTypeChanges=false]`);
      continue;
    }
    const col = columnsInfo.find((c) => c.columnName === change.columnName);
    if (col === undefined) continue;
    // el ALTER interpola el tipo dos veces (TYPE y el cast del USING): se valida antes de generarlo
    const identError = validateIdentifier(col.columnName, "columnName");
    const typeError = validateColumnType(col);
    if (identError !== null || typeError !== null) {
      for (const message of [identError, typeError].filter((e): e is string => e !== null)) {
        result.errors.push(`alter ${tableName}.${change.columnName}: ${message}`);
      }
      continue;
    }
    const sql = buildAlterColumnTypeSql(tableName, col);
    result.sql.push(sql);
    if (applyChanges) {
      try {
        await run(sql);
        result.typeChanged.push(`${change.columnName} (${change.actualType} -> ${change.expectedType})`);
      } catch (error) {
        result.errors.push(`alter ${tableName}.${change.columnName} (${change.actualType} -> ${change.expectedType}): ${String(error)}`);
      }
    } else {
      result.typeChanged.push(`${change.columnName} (${change.actualType} -> ${change.expectedType})`);
    }
  }

  if (applyDefaults) {
    for (const col of diff.toSetDefault) {
      // el default se interpola en el DDL: se valida antes, igual que una columna nueva
      const colErrors = [validateIdentifier(col.columnName, "columnName"), validateColumnDefault(col)].filter((e): e is string => e !== null);
      if (colErrors.length > 0) {
        for (const message of colErrors) result.errors.push(`default ${tableName}.${col.columnName}: ${message}`);
        continue;
      }
      const sql = buildSetDefaultSql(tableName, col);
      result.sql.push(sql);
      if (applyChanges) {
        try {
          await run(sql);
          result.defaultsSet.push(col.columnName);
        } catch (error) {
          result.errors.push(`default ${tableName}.${col.columnName}: ${String(error)}`);
        }
      } else {
        result.defaultsSet.push(col.columnName);
      }
    }
  }

  if (applyForeignKeys) {
    await reconcileForeignKeys(run, columnsInfo, tableName, result, applyChanges);
  }

  return result;
}

/**
 * Crea las FK declaradas que falten y recrea las que existan con otra accion de borrado.
 *
 * Es lo que cierra el hueco de `buildAddColumnSql`: una columna agregada a una tabla que ya existia
 * nunca recibia su FK, y habia que escribir el ALTER a mano en cada consumidor.
 *
 * Solo toca las FK que el modelo declara. Las que existen en la base y no estan en el modelo se
 * dejan como estan: pueden venir de otro sistema o de una decision deliberada.
 *
 * @param {SqlRunner} run ejecutor
 * @param {IHuemulColumnDef[]} columnsInfo modelo
 * @param {string} tableName tabla
 * @param {ITableSyncResult} result resultado a completar
 * @param {boolean} applyChanges false = solo reporta el SQL
 * @return {Promise<void>}
 */
async function reconcileForeignKeys(run: SqlRunner, columnsInfo: IHuemulColumnDef[], tableName: string, result: ITableSyncResult, applyChanges: boolean): Promise<void> {
  const declaradas = modelForeignKeys(columnsInfo, tableName);
  if (declaradas.length === 0) return;

  let actuales: {constraintName: string, columnName: string, deleteRule: string}[];
  try {
    const rows = await run(informationSchemaForeignKeysSql(tableName));
    actuales = rows.map((r) => ({
      constraintName: String(r["constraintName"] ?? ""),
      columnName: String(r["columnName"] ?? ""),
      deleteRule: String(r["deleteRule"] ?? "").toUpperCase(),
    }));
  } catch (error) {
    result.errors.push(`introspect fk ${tableName}: ${String(error)}`);
    return;
  }

  for (const fk of declaradas) {
    // se busca por COLUMNA y no por nombre: una FK creada a mano pudo quedar con otro nombre, y
    // crear una segunda sobre la misma columna no falla en PostgreSQL, solo duplica el chequeo
    const actual = actuales.find((a) => a.columnName === fk.columnName);
    if (actual !== undefined && actual.deleteRule === fk.onDelete) continue;

    const sentencias: string[] = [];
    if (actual !== undefined) {
      sentencias.push(buildDropConstraintSql(tableName, actual.constraintName));
    }
    sentencias.push(buildAddForeignKeySql(tableName, fk));

    for (const sql of sentencias) result.sql.push(sql);
    if (!applyChanges) {
      result.foreignKeys.push(`${fk.constraintName} (${fk.onDelete}) [would be ${actual === undefined ? "created" : "recreated"}]`);
      continue;
    }

    try {
      for (const sql of sentencias) await run(sql);
      result.foreignKeys.push(`${fk.constraintName} (${fk.onDelete})${actual === undefined ? "" : ` [era ${actual.deleteRule}]`}`);
    } catch (error) {
      result.errors.push(`fk ${tableName}.${fk.columnName}: ${String(error)}`);
    }
  }
}

/**
 * Sincroniza varios módulos/tablas en secuencia. El consumidor decide el orden (p.ej. ordenar por FK).
 * @param {SqlRunner} run
 * @param {ISyncModule[]} modules
 * @param {ISchemaSyncOptions} opts
 * @return {Promise<ITableSyncResult[]>}
 */
export async function syncSchema(run: SqlRunner, modules: ISyncModule[], opts?: ISchemaSyncOptions): Promise<ITableSyncResult[]> {
  const results: ITableSyncResult[] = [];
  for (const mod of modules) {
    results.push(await syncTableSchema(run, mod.columnsInfo, mod.tableName, opts));
  }
  return results;
}
