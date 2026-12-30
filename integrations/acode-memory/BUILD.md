# Build the Acode plugin

Use Node.js 22 or newer for the build and tests. No npm install is needed. Run these commands from this directory.

```sh
node build.mjs
node --test offline.test.mjs plugin.test.mjs
zip memro-acode-0.2.2.zip index.js plugin.json icon.png readme.md changelogs.md
```

On Windows use Git Bash for the shell test and PowerShell Compress-Archive for packaging. The tests run the generated helper in a temporary home. Only the five listed files belong at the archive root. Upload the same ZIP to the website downloads directory.
