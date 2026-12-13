# Security Policy

## Scope

AI-Hammer is a local CLI and MCP server for Source 1 map authoring.

- Core VMF/CSG/audit/rendering operations run purely in-process with zero third-party runtime dependencies.
- Native compiler invocation (`vbsp.exe` / `vvis.exe` / `vrad.exe`) uses `shell: false` and strict argv validation (`compile.map`) so untrusted flags or shell injection payloads are rejected before process creation.
- File operations never overwrite arbitrary paths outside the explicit target VMF/session parameters.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories (or open a minimal issue without exploit details and request a private channel). Do not include local paths, credentials, or private game assets in reports.
