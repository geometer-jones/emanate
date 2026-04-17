declare module "sql.js" {
	interface Database {
		run(sql: string, params?: unknown[]): void;
		exec(sql: string, params?: unknown[]): { columns: string[]; values: unknown[][] }[];
		getRowsModified(): number;
		close(): void;
		export(): Uint8Array;
	}
	interface SqlJsStatic {
		Database: new (data?: ArrayLike<number>) => Database;
	}
	export default function initSqlJs(config?: unknown): Promise<SqlJsStatic>;
	export type { Database };
}
