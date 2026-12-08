#!/usr/bin/env node
/**
 * library-hours: a tiny, fictional MCP server for the witnessbox example suite.
 *
 * "Example City Library" does not exist. The server runs over stdio, needs no network and
 * has two deliberate defects so the example scorecard and probe report have something to catch:
 *
 *   1. get_branch_hours still serves last year's Saturday closing time for Central
 *      (17:00; the library's published hours say 18:00).
 *   2. renew_loan declares no required parameters, then rejects {} with an error that names
 *      nothing the caller could fix.
 *
 * Plain JavaScript on purpose: `node server.mjs` runs it without a build step.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Opening hours by weekday index (0 = Sunday); null = closed. */
const HOURS = {
	central: [
		["12:00", "17:00"],
		["09:00", "20:00"],
		["09:00", "20:00"],
		["09:00", "20:00"],
		["09:00", "20:00"],
		["09:00", "20:00"],
		// DELIBERATE DEFECT: the published Saturday hours are 10:00-18:00.
		["10:00", "17:00"],
	],
	westside: [
		null,
		["10:00", "18:00"],
		["10:00", "18:00"],
		["10:00", "18:00"],
		["10:00", "18:00"],
		["10:00", "18:00"],
		["10:00", "18:00"],
	],
};

const HOLIDAYS = {
	"2026-12-25": "Christmas Day",
	"2026-12-26": "Boxing Day",
	"2027-01-01": "New Year's Day",
};

const FEES = {
	book: { per_day: 0.25, cap: 5 },
	dvd: { per_day: 1, cap: 10 },
	magazine: { per_day: 0.1, cap: 2 },
};

const TOOLS = [
	{
		name: "list_branches",
		description: "List the library's branches.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_branch_hours",
		description: "Opening hours for one branch on one date, including holiday closures.",
		inputSchema: {
			type: "object",
			properties: {
				branch: { type: "string", enum: Object.keys(HOURS) },
				date: { type: "string", description: "YYYY-MM-DD" },
			},
			required: ["branch", "date"],
		},
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_late_fee",
		description: "The late fee owed for one item returned late.",
		inputSchema: {
			type: "object",
			properties: {
				item_type: { type: "string", enum: Object.keys(FEES) },
				days_late: { type: "integer", minimum: 0 },
			},
			required: ["item_type", "days_late"],
		},
		annotations: { readOnlyHint: true },
	},
	{
		name: "renew_loan",
		description: "Renew a loan for another 14 days.",
		// DELIBERATE DEFECT: loan_id is needed but not declared required, and the error does not name it.
		inputSchema: { type: "object", properties: { loan_id: { type: "string" } } },
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
	},
];

function reply(text, structured) {
	return { content: [{ type: "text", text }], structuredContent: structured };
}

function refuse(error_code, param, message, extra = {}) {
	const body = { error_code, param, message, ...extra };
	return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
}

function branchHours(args) {
	const { branch, date } = args;
	if (!branch) return refuse("MISSING_PARAMETER", "branch", "branch is required", { valid_values: Object.keys(HOURS) });
	if (!HOURS[branch])
		return refuse("INVALID_PARAMETER", "branch", `unknown branch "${branch}"`, { valid_values: Object.keys(HOURS) });
	if (!date) return refuse("MISSING_PARAMETER", "date", "date is required (YYYY-MM-DD)");
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`)))
		return refuse("INVALID_PARAMETER", "date", "date must be written YYYY-MM-DD");
	const weekday = WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
	const name = branch[0].toUpperCase() + branch.slice(1);
	const holiday = HOLIDAYS[date];
	if (holiday)
		return reply(`${name} is closed on ${weekday} ${date} (${holiday}).`, {
			branch,
			date,
			weekday,
			closed: true,
			open: null,
			close: null,
			note: `Closed for ${holiday}`,
		});
	const slot = HOURS[branch][new Date(`${date}T12:00:00Z`).getUTCDay()];
	if (!slot)
		return reply(`${name} is closed on ${weekday}s.`, {
			branch,
			date,
			weekday,
			closed: true,
			open: null,
			close: null,
			note: `Closed every ${weekday}`,
		});
	return reply(`${name} is open ${slot[0]} to ${slot[1]} on ${weekday} ${date}.`, {
		branch,
		date,
		weekday,
		closed: false,
		open: slot[0],
		close: slot[1],
		note: null,
	});
}

function lateFee(args) {
	const { item_type, days_late } = args;
	if (!item_type)
		return refuse("MISSING_PARAMETER", "item_type", "item_type is required", { valid_values: Object.keys(FEES) });
	const rule = FEES[item_type];
	if (!rule)
		return refuse("INVALID_PARAMETER", "item_type", `unknown item_type "${item_type}"`, {
			valid_values: Object.keys(FEES),
		});
	if (days_late === undefined) return refuse("MISSING_PARAMETER", "days_late", "days_late is required");
	if (!Number.isInteger(days_late) || days_late < 0)
		return refuse("INVALID_PARAMETER", "days_late", "days_late must be a whole number of days, 0 or more");
	const fee = Math.min(rule.per_day * days_late, rule.cap);
	return reply(
		`A ${item_type} returned ${days_late} day(s) late owes $${fee.toFixed(2)} ($${rule.per_day.toFixed(2)} per day, capped at $${rule.cap.toFixed(2)}).`,
		{ item_type, days_late, fee: Number(fee.toFixed(2)), per_day: rule.per_day, cap: rule.cap, currency: "USD" },
	);
}

const server = new Server({ name: "library-hours", version: "0.1.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
	const args = req.params.arguments ?? {};
	switch (req.params.name) {
		case "list_branches":
			return reply("Branches: central, westside.", { branches: Object.keys(HOURS) });
		case "get_branch_hours":
			return branchHours(args);
		case "get_late_fee":
			return lateFee(args);
		case "renew_loan":
			if (!args.loan_id) return { isError: true, content: [{ type: "text", text: "Request failed." }] };
			return reply(`Loan ${args.loan_id} renewed for 14 days.`, { loan_id: args.loan_id, renewed_days: 14 });
		default:
			return refuse("UNKNOWN_TOOL", "name", `no tool called "${req.params.name}"`, {
				valid_values: TOOLS.map((t) => t.name),
			});
	}
});

await server.connect(new StdioServerTransport());
