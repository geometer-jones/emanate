const suppressedDeleteTombstones = new Set<string>();

export function suppressNextDeleteTombstone(filePath: string): void {
	suppressedDeleteTombstones.add(filePath);
}

export function consumeDeleteTombstoneSuppression(filePath: string): boolean {
	return suppressedDeleteTombstones.delete(filePath);
}
