import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { splitWire as split, pieceKey, commonEnds, encodeLayout, decodeLayout, type WirePiece } from "../../src/sync/wire-pieces.js";

/** The fixtures are sized for these cut sizes, so the tests pin them rather than follow the defaults. */
const splitWire = (b: Uint8Array) => split(b, { splitBytes: 1024, blockBytes: 256 });

/** A synthetic chat request: a system prompt, tools, and `turns` messages. */
function request(turns: string[], opts: { toolsLast?: boolean; pretty?: boolean } = {}): Buffer {
	const tools = [1, 2, 3].map((i) => ({ name: `tool_${i}`, description: `does thing ${i} `.repeat(40), parameters: { type: "object" } }));
	const messages = turns.map((t, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: t }));
	const body = opts.toolsLast
		? { model: "m-1", system: "You are a test. ".repeat(100), messages, tools, stream: true }
		: { model: "m-1", system: "You are a test. ".repeat(100), tools, messages, stream: true };
	return Buffer.from(opts.pretty ? JSON.stringify(body, null, 2) : JSON.stringify(body));
}

function joined(pieces: WirePiece[]): Buffer {
	return Buffer.concat(pieces.map((p) => p.bytes));
}

const big = (c: string) => c.repeat(5000);

describe("splitWire", () => {
	it("returns pieces whose concatenation is the input, byte for byte", () => {
		const inputs = [
			request(["hello", big("a"), "short", big("b")]),
			request(["hello", big("a")], { pretty: true }),
			Buffer.from('{"k":"\\u00e9\\"quoted\\"","n":[1,2.5e3,true,null],"s":"' + "é".repeat(3000) + '"}'),
			Buffer.from('  {"a":[' + Array.from({ length: 400 }, (_, i) => `{"i":${i},"t":"${"z".repeat(20)}"}`).join(",") + "]}\n"),
			Buffer.from('{"a":1}{"b":2}{"c":3}'),
			Buffer.from("data: not json at all\n\n"),
			Buffer.from('{"unterminated": ["x", '),
			Buffer.alloc(0),
		];
		for (const input of inputs) assert.ok(joined(splitWire(input)).equals(input));
	});

	it("cuts with the default sizes too, and still gives the input back", () => {
		const input = request(["hello", big("a"), "short", big("b")]);
		assert.ok(Buffer.concat(split(input).map((p) => p.bytes)).equals(input));
	});

	it("keeps a body at or below the split size as one piece", () => {
		const small = Buffer.from(JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }));
		const pieces = splitWire(small);
		assert.equal(pieces.length, 1);
		assert.ok(pieces[0]!.bytes.equals(small));
	});

	it("splits a large body at its members and stores each large member as a block", () => {
		const pieces = splitWire(request(["hello", big("a"), "short", big("b")]));
		const blocks = pieces.filter((p) => p.kind === "block");
		// The system prompt, the three tools and the two large messages are blocks.
		assert.ok(blocks.length >= 6, `expected at least 6 blocks, got ${blocks.length}`);
		for (const b of blocks) assert.equal(b.kind === "block" && b.hash.length, 32);
		// A large message is its own block, so the same text in another request finds the same block.
		const aBlock = blocks.find((b) => b.bytes.includes(Buffer.from("aaaa")));
		assert.ok(aBlock && !aBlock.bytes.includes(Buffer.from("bbbb")));
	});

	it("gives the input back when a container that follows glue turns out not to be JSON", () => {
		const inner = '"' + "a".repeat(3000) + '"';
		const bodies = [
			'{"k":[' + inner + "}}",
			'{"k":[' + inner + "," + inner + "}}",
			'{"a":1,"k":{"x":' + inner + "]}",
			'[[' + inner + "}," + inner + "]",
			'{"k":[' + inner + "," + '{"z":' + inner + "]]}",
		];
		for (const s of bodies) {
			for (const opts of [{ splitBytes: 1024, blockBytes: 256 }, {}]) assert.equal(joined(split(Buffer.from(s), opts)).toString(), s, s.slice(0, 12));
		}
	});

	it("treats malformed or non-JSON input as one piece", () => {
		for (const s of ['{"unterminated": ["x", ' + "y".repeat(3000), "data: " + "q".repeat(3000)]) {
			const pieces = splitWire(Buffer.from(s));
			assert.equal(pieces.length, 1);
		}
	});
});

describe("commonEnds", () => {
	it("finds the shared head when a request appends messages to the previous one", () => {
		const turns = ["hello", big("a"), "short", big("b")];
		const first = splitWire(request(turns)).map(pieceKey);
		const second = splitWire(request([...turns, "next question", big("c")])).map(pieceKey);
		const { head, tail } = commonEnds(first, second);
		// Every piece of the first request is reused by the second: the messages as its head, the closing glue as its tail.
		assert.equal(head + tail, first.length, `head ${head} + tail ${tail} of ${first.length}`);
		assert.ok(head >= first.length - 3, `head ${head} of ${first.length}`);
	});

	it("finds the shared tail when the tools come after the messages", () => {
		const turns = ["hello", big("a"), "short", big("b")];
		const first = splitWire(request(turns, { toolsLast: true })).map(pieceKey);
		const second = splitWire(request([...turns, "next", big("c")], { toolsLast: true })).map(pieceKey);
		const { head, tail } = commonEnds(first, second);
		assert.ok(head > 0);
		assert.ok(tail >= 3, `tail ${tail}`);
	});

	it("never lets the head and the tail overlap", () => {
		const a = ["x", "y", "x"];
		const b = ["x", "y", "x", "y", "x"];
		const { head, tail } = commonEnds(a, b);
		assert.ok(head + tail <= a.length);
	});
});

describe("layout encoding", () => {
	it("rejects a literal length too long to be real", () => {
		assert.throws(() => decodeLayout(Buffer.from([0x02, ...new Array<number>(150).fill(0x80), 0x00])), /wire layout/);
		assert.throws(() => decodeLayout(Buffer.from([0x02, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f])), /wire layout/);
	});

	it("round-trips block references and literals", () => {
		const pieces = splitWire(request(["hello", big("a"), "short", big("b")]));
		const layout = pieces.map((p) => (p.kind === "block" ? { hash: p.hash } : { literal: p.bytes }));
		const decoded = decodeLayout(encodeLayout(layout));
		assert.equal(decoded.length, layout.length);
		for (let i = 0; i < layout.length; i++) {
			const a = layout[i]!;
			const d = decoded[i]!;
			if ("hash" in a) assert.ok("hash" in d && d.hash.equals(a.hash));
			else assert.ok("literal" in d && d.literal.equals(a.literal));
		}
	});
});
