# Contributing to AI-Hammer

Thank you for your interest in contributing to **AI-Hammer**!

## Engineering Principles

AI-Hammer follows a strict **zero-runtime-dependency** and **first-principles** architecture (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)):

1. **Zero external dependencies**: Core modules must use only built-in Node.js (`>=22`) APIs.
2. **Binary ground truth & global invariants**: Prefer general geometric, topological, or binary-format primitives over map-specific heuristics.
3. **Keep the 18-command surface clean**: New capabilities should extend the existing 18 orthogonal commands in `src/app/ai-commands.mjs` rather than fragmenting the top-level API.
4. **Headless-testable by default**: Every PR must include tests that run cleanly in CI without Steam, Garry's Mod, or Valve SDK binaries installed.

## Local Development

```bash
# Run core headless test suite
npm test

# Inspect all 18 orthogonal commands & schemas
node bin/ai-hammer.mjs help

# Check local Windows Source 1 toolchain availability (optional)
node bin/ai-hammer.mjs doctor
```

## Pull Requests

- Keep PRs focused and well-tested.
- Never commit `.bsp`, `.prt`, `.lin`, local absolute paths, or copyrighted game assets.
- Make sure both Windows and Ubuntu CI checks pass.
