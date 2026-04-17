import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getLatestEventsPerFile: vi.fn(),
	saveEvent: vi.fn(),
	markBroadcast: vi.fn(),
	signEvent: vi.fn(),
	publishToRelays: vi.fn(),
	getOutboxRelays: vi.fn(),
}));

vi.mock("../store", () => ({
	getLatestEventsPerFile: mocks.getLatestEventsPerFile,
	saveEvent: mocks.saveEvent,
	markBroadcast: mocks.markBroadcast,
}));

vi.mock("../signer", () => ({
	signEvent: mocks.signEvent,
}));

vi.mock("../relay", () => ({
	publishToRelays: mocks.publishToRelays,
}));

vi.mock("../settings", () => ({
	getOutboxRelays: mocks.getOutboxRelays,
}));

import { createCheckpoint, startCheckpointScheduler, stopCheckpointScheduler } from "../checkpoint";

describe("checkpoint", () => {
	const plugin = {
		settings: {
			privateKey: "plain-secret",
			checkpointIntervalHours: 1,
		},
	} as any;

	const chainTips = [
		{
			id: "evt-a",
			tags: [
				["file", "notes/a.md"],
				["title", "Alpha"],
			],
		},
		{
			id: "evt-b",
			tags: [
				["file", "notes/b.md"],
				["title", "Beta"],
			],
		},
	];

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
		mocks.getLatestEventsPerFile.mockReturnValue(chainTips);
		mocks.signEvent.mockResolvedValue({
			ok: true,
			event: {
				id: "checkpoint-1",
				pubkey: "pubkey-1",
				kind: 1,
				content: "{}",
				created_at: 1,
				sig: "sig-1",
				tags: [],
			},
		});
		mocks.getOutboxRelays.mockReturnValue(["wss://relay.example"]);
		mocks.publishToRelays.mockResolvedValue([{ success: true }]);
	});

	afterEach(() => {
		stopCheckpointScheduler();
		vi.useRealTimers();
	});

	it("does nothing when no private key is configured", async () => {
		await createCheckpoint({
			settings: {
				privateKey: "",
			},
		} as any);

		expect(mocks.signEvent).not.toHaveBeenCalled();
		expect(mocks.saveEvent).not.toHaveBeenCalled();
	});

	it("does nothing when there are no chain tips to anchor", async () => {
		mocks.getLatestEventsPerFile.mockReturnValue([]);

		await createCheckpoint(plugin);

		expect(mocks.signEvent).not.toHaveBeenCalled();
		expect(mocks.saveEvent).not.toHaveBeenCalled();
	});

	it("creates a checkpoint event with one chain tag per latest file tip", async () => {
		await createCheckpoint(plugin);

		expect(mocks.signEvent).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: 1,
				created_at: expect.any(Number),
			}),
			"plain-secret"
		);

		const template = mocks.signEvent.mock.calls[0][0];
		expect(template.tags).toEqual([
			["client", "emanate"],
			["checkpoint"],
			["e", "evt-a", "", "chain"],
			["file", "notes/a.md"],
			["title", "Alpha"],
			["e", "evt-b", "", "chain"],
			["file", "notes/b.md"],
			["title", "Beta"],
		]);
		expect(JSON.parse(template.content)).toEqual({
			files: 2,
			timestamp: expect.any(String),
		});
		expect(mocks.saveEvent).toHaveBeenCalledWith(
			expect.objectContaining({ id: "checkpoint-1" }),
			{ filePath: null, source: "local" }
		);
		expect(mocks.publishToRelays).toHaveBeenCalledWith(
			expect.objectContaining({ id: "checkpoint-1" }),
			["wss://relay.example"]
		);
		expect(mocks.markBroadcast).toHaveBeenCalledWith("checkpoint-1");
	});

	it("stops after a signing failure", async () => {
		mocks.signEvent.mockResolvedValue({
			ok: false,
			error: "bad key",
		});

		await createCheckpoint(plugin);

		expect(mocks.saveEvent).not.toHaveBeenCalled();
		expect(mocks.publishToRelays).not.toHaveBeenCalled();
		expect(mocks.markBroadcast).not.toHaveBeenCalled();
	});

	it("saves a checkpoint locally even when no outbox relays are configured", async () => {
		mocks.getOutboxRelays.mockReturnValue([]);

		await createCheckpoint(plugin);

		expect(mocks.saveEvent).toHaveBeenCalledTimes(1);
		expect(mocks.publishToRelays).not.toHaveBeenCalled();
		expect(mocks.markBroadcast).not.toHaveBeenCalled();
	});

	it("marks the checkpoint broadcast only when at least one relay succeeds", async () => {
		mocks.publishToRelays.mockResolvedValue([{ success: false }, { success: false }]);

		await createCheckpoint(plugin);

		expect(mocks.markBroadcast).not.toHaveBeenCalled();
	});

	it("schedules an initial checkpoint after one minute and then repeats on the configured interval", async () => {
		vi.useFakeTimers();

		startCheckpointScheduler(plugin);

		await vi.advanceTimersByTimeAsync(59_000);
		expect(mocks.signEvent).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1_000);
		expect(mocks.signEvent).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
		expect(mocks.signEvent).toHaveBeenCalledTimes(2);
	});

	it("does not schedule checkpoints when the interval is disabled", async () => {
		vi.useFakeTimers();

		startCheckpointScheduler({
			settings: {
				privateKey: "plain-secret",
				checkpointIntervalHours: 0,
			},
		} as any);

		await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
		expect(mocks.signEvent).not.toHaveBeenCalled();
	});

	it("clears the pending initial timeout when the scheduler is stopped", async () => {
		vi.useFakeTimers();

		startCheckpointScheduler(plugin);
		stopCheckpointScheduler();

		await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
		expect(mocks.signEvent).not.toHaveBeenCalled();
	});
});
