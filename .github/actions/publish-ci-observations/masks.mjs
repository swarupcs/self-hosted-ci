const controls = /\x1b\][^\x07\n]*(?:\x07|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]/g;
const nonPrinting = /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const prefix = /^(?:::add-mask|##\[add-mask)\b/i;
const command =
  /^(?:::add-mask(?:[ \t][^:\r\n]*)?::|##\[add-mask(?:[ \t][^\]\r\n]*)?\])/i;
const decoded = { "%0A": "\n", "%0D": "\r", "%25": "%" };
const maximumMasks = 64;

function clean(text) {
  return text.replace(controls, "").replace(nonPrinting, "");
}

export function outputMasks(...initial) {
  const values = new Set();
  let enabled = true;

  function register(text) {
    if (!enabled || !text) return;
    if (Buffer.byteLength(text) > 32_000) {
      enabled = false;
      return;
    }
    for (const line of text.split(/\r\n|\r|\n/)) {
      const value = clean(line).trim();
      if (!value || values.has(value)) continue;
      if (value.length > 7900 || values.size >= maximumMasks) {
        enabled = false;
        return;
      }
      values.add(value);
    }
  }

  for (const text of initial) register(text);
  return {
    get enabled() {
      return enabled;
    },
    register,
    overflowingLine(start) {
      const text = clean(start).trimStart();
      if (!text || prefix.test(text)) enabled = false;
    },
    line(line) {
      if (!enabled) return;
      const text = clean(line);
      const trimmed = text.trimStart();
      if (!prefix.test(trimmed)) return text;
      const match = command.exec(trimmed);
      if (!match) {
        enabled = false;
        return;
      }
      register(
        trimmed
          .slice(match[0].length)
          .replace(/%0A|%0D|%25/g, (token) => decoded[token]),
      );
    },
    redact(text) {
      if (!enabled) return "";
      if (!values.size) return text;
      // Merge all overlapping literal matches before replacing any of them.
      const coverage = new Int32Array(text.length + 1);
      for (const value of values) {
        for (
          let at = text.indexOf(value);
          at >= 0;
          at = text.indexOf(value, at + 1)
        ) {
          coverage[at]++;
          coverage[at + value.length]--;
        }
      }
      let overlap = 0;
      let cursor = 0;
      const redacted = [];
      for (let index = 0; index <= text.length; index++) {
        const next = overlap + coverage[index];
        if (!overlap && next)
          redacted.push(text.slice(cursor, index), "[redacted]");
        if (overlap && !next) cursor = index;
        overlap = next;
      }
      return redacted.length ? redacted.join("") + text.slice(cursor) : text;
    },
  };
}
