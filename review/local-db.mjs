// D1 methods used by the Worker, backed by Node's local SQLite for preview/tests.
export function localD1(database) {
  function prepare(sql, values = []) {
    const statement = database.prepare(sql);
    return {
      bind: (...args) => prepare(sql, args),
      first: () => statement.get(...values) ?? null,
      all: () => ({results: statement.all(...values)}),
      run: () => ({meta: {changes: Number(statement.run(...values).changes)}}),
    };
  }
  return {
    prepare,
    batch(statements) {
      database.exec('BEGIN');
      try {
        const result = statements.map(statement => statement.all());
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
