# Provider credentials

Settings saves provider keys in the Recurse-owned Pi credential store. The auth worker uses Pi’s file lock to change credentials. Settings returns connection status, not key values.

Gemini uses a Google AI Studio API key. It has its own storage entry, separate from any custom endpoint named `google`. Built-in Gemini does not use shell environment keys. Saving or removing the key refreshes model availability without changing an existing effort level’s model.
