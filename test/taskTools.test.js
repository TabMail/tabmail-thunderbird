/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// taskTools.test.js — Tests for the check of a task's text for item numbers and IDs, and for formatting

import { describe, it, expect, vi } from "vitest";

vi.mock("../agent/modules/utils.js", () => ({ log: () => {} }));

const { itemReferenceError } = await import("../agent/modules/kbTaskParser.js");

// ---------------------------------------------------------------------------
// Replicated formatTaskEntry from task_add.js
// ---------------------------------------------------------------------------

function formatTaskEntry(text, scheduleDays, scheduleDate, scheduleTime, tz) {
	if (scheduleDate) {
		return `[Task] Once ${scheduleDate} ${scheduleTime} [${tz}], ${text}`;
	}
	return `[Task] Schedule ${scheduleDays} ${scheduleTime} [${tz}], ${text}`;
}

// ---------------------------------------------------------------------------
// Replicated validateScheduleDays from task_add.js
// ---------------------------------------------------------------------------

const VALID_DAYS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const VALID_PRESETS = new Set(["daily", "weekdays", "weekends"]);

function validateScheduleDays(raw) {
	const val = raw.toLowerCase().trim();
	if (VALID_PRESETS.has(val)) return val;
	const parts = val.split(",").map(d => d.trim());
	if (parts.length === 0) return null;
	for (const part of parts) {
		if (!VALID_DAYS.has(part)) return null;
	}
	return parts.join(",");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("itemReferenceError", () => {
	it("rejects [Email](N) references", () => {
		expect(itemReferenceError("follow up on [Email](3) from Bob")).not.toBeNull();
	});

	it("rejects [Email](N) case-insensitive", () => {
		expect(itemReferenceError("check [email](5)")).not.toBeNull();
	});

	it("rejects [Event](N) references", () => {
		expect(itemReferenceError("cancel [Event](12)")).not.toBeNull();
	});

	it("rejects [Contact](N) references", () => {
		expect(itemReferenceError("update [Contact](7)")).not.toBeNull();
	});

	it("rejects unique_id patterns", () => {
		expect(itemReferenceError("check unique_id: abc123")).not.toBeNull();
		expect(itemReferenceError("read message_id=xyz")).not.toBeNull();
	});

	it("accepts clean instructions", () => {
		expect(itemReferenceError("summarize important unread emails")).toBeNull();
		expect(itemReferenceError("check for urgent emails from Alice")).toBeNull();
		expect(itemReferenceError("give me a daily digest")).toBeNull();
	});

	it("accepts email addresses (not [Email](N))", () => {
		expect(itemReferenceError("check emails from bob@example.com")).toBeNull();
	});
});

describe("formatTaskEntry", () => {
	it("formats recurring task", () => {
		const entry = formatTaskEntry("Morning digest", "weekdays", null, "09:00", "America/Vancouver");
		expect(entry).toBe("[Task] Schedule weekdays 09:00 [America/Vancouver], Morning digest");
	});

	it("formats one-off task", () => {
		const entry = formatTaskEntry("Check Bob's reply", null, "2026/03/28", "15:00", "America/Vancouver");
		expect(entry).toBe("[Task] Once 2026/03/28 15:00 [America/Vancouver], Check Bob's reply");
	});
});

describe("validateScheduleDays", () => {
	it("accepts presets", () => {
		expect(validateScheduleDays("daily")).toBe("daily");
		expect(validateScheduleDays("weekdays")).toBe("weekdays");
		expect(validateScheduleDays("weekends")).toBe("weekends");
	});

	it("accepts comma-separated days", () => {
		expect(validateScheduleDays("mon,wed,fri")).toBe("mon,wed,fri");
	});

	it("rejects invalid days", () => {
		expect(validateScheduleDays("xyz")).toBeNull();
		expect(validateScheduleDays("mon,xyz")).toBeNull();
	});

	it("is case-insensitive", () => {
		expect(validateScheduleDays("WEEKDAYS")).toBe("weekdays");
		expect(validateScheduleDays("Mon,Wed")).toBe("mon,wed");
	});

	it("trims whitespace", () => {
		expect(validateScheduleDays("  daily  ")).toBe("daily");
		expect(validateScheduleDays("mon, wed, fri")).toBe("mon,wed,fri");
	});
});
