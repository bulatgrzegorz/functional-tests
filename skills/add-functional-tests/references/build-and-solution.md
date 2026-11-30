# Build settings and solutions

What the repo's build setup means for the two new projects (the AppHost and the tests), and the step 4 questions it
can raise.

## Central package management

`Directory.Packages.props` with `ManagePackageVersionsCentrally`: new versions go there, and `PackageReference` has no
`Version`. Copy the reference's pin comments next to their versions.

Central transitive pinning (`CentralPackageTransitivePinningEnabled`) with versions for an older TFM (say
`Microsoft.Extensions.*` 10.x) breaks the net11 projects' restore with `NU1109` downgrades. Lift only the pins NU1109
names, in the two new projects: `<PackageReference Include="<id>" VersionOverride="<version>" />` with a comment
(unless the repo turned `CentralPackageVersionOverrideEnabled` off; then a `PackageVersion` conditioned on
`'$(TargetFramework)'=='net11.0'`). Don't turn pinning off: the pins are usually security fixes, and NU190x warnings
come back. Don't raise the central version either: that changes the API's dependencies.

## Directory.Build.props and .targets

Their settings (TreatWarningsAsErrors, analyzers, TFM, `UseArtifactsOutput`) apply to the new projects too. Fix the
warnings they raise in the copied code; don't turn the settings off. MSBuild takes only the nearest
`Directory.Build.props`, so check the one in the tests folder: it may not import the root one.

Props and targets can inject `PackageReference`s, global usings and the TFM into every project: set the TFM in the new
projects explicitly, and override a version that clashes with Aspire's (NU1605) with
`<PackageReference Update="..." Version="..." />` in the new project. Never change the shared file for it.

Strict analyzers (`AnalysisMode=AllEnabledByDefault`, Sonar) flag the copied code and the `Should_X_When_Y` names.
Give the new test project the `NoWarn` list the repo's own test projects use (that is the repo's setting, not switching
it off), fix the rest with small edits, and list them in the report.

## Git submodules

`.gitmodules`: `git submodule update --init` before building. Don't edit code inside a submodule (another repo): hook
in from the repo's own code (`services.ConfigureOpenTelemetryTracerProvider(...)` and the like), and list what would
need a submodule change in the report.

## Solutions

- An API can be in more than one solution, and a folder with its own `Directory.Build.props`,
  `Directory.Packages.props` or `NuGet.Config` is a product root of its own. A functional tests' own solution goes at
  the API's product root.
- If the `.sln`/`.slnx` needs workloads you lack (MAUI: `NETSDK1147`), CI usually builds a `.slnf`. Build that, and add
  the new projects to every `.slnf` CI builds or tests.
- Keep the new projects out of any solution that CI or a Dockerfile builds with an older SDK (`FROM .../sdk:10.0`,
  `setup-dotnet 10.0.x`), or that the contributing docs tell people to build with one: net11 projects break that build
  (NETSDK1045), whatever the runner.
- Before adding projects to a solution or `.slnf`, grep CI for its name: a script that checks project lists or
  boundaries means you report it instead of adding.
- Say in the report what a solution-level `dotnet test` now runs (the whole stack, if the tests are in it).

## Test runner

TUnit runs on Microsoft.Testing.Platform (MTP). A project runs on MTP when it opts in: TUnit, MSTest.Sdk, or
`UseMicrosoftTestingPlatformRunner`. xUnit v2, NUnit/MSTest with `Microsoft.NET.Test.Sdk` and no MTP runner, and xUnit
v3 with `Microsoft.NET.Test.Sdk` + `xunit.runner.visualstudio` are VSTest.

- Every existing test project on MTP, or none at all: add `"test": { "runner": "Microsoft.Testing.Platform" }` to
  `global.json`, as the reference does.
- Some on VSTest: the two can't share one solution on SDK 10+. `dotnet test <sln>` fails with `Testing with VSTest
  target is no longer supported by Microsoft.Testing.Platform`, even without the `global.json` switch, and
  `IsTestProject=false` doesn't avoid it. Ask in step 4: *Keep the functional tests in their own solution
  (Recommended)* (a `<Name>.FunctionalTests.slnx` with the API, AppHost and tests, run with
  `dotnet run --project <tests csproj>`) / *Move the repo's tests to MTP* (each framework's MTP runner, then rerun them).
  Never leave the repo's `dotnet test` broken.
- Grep CI, Dockerfiles and docs for `dotnet test ... --filter` (VSTest syntax MTP rejects; TUnit takes
  `--treenode-filter`) and for scripts that rewrite `global.json`.

## SDK

`global.json` pins an older SDK (`rollForward` short of `latestMajor`), so SDK 11 is never chosen. Ask in step 4:
*Allow the newer SDK, `rollForward: latestMajor` (Recommended)* (CI then needs that SDK to build the new projects) /
*Stop*. The API keeps its TFM; its runtime is in step 2.

## Aspire upgrade

The repo pins another Aspire version (`Aspire.AppHost.Sdk/x`, `Aspire.Hosting.*` in `Directory.Packages.props`). Ask in
step 4: *Move to <reference version> (Recommended)* / *Keep <x>*. The tests' TUnit.Aspire needs the reference's
`Aspire.Hosting.Testing`, and a central version moves every project that uses it.

Moving an existing AppHost to the reference's shape:

- `Microsoft.NET.Sdk` with the `Aspire.Hosting.AppHost` and `Aspire.Hosting.Dotnet` packages (not `Aspire.AppHost.Sdk`,
  obsolete: `ASPIRE012`).
- `AddDotnetProject(name, path)` instead of `AddProject<Projects.X>()` (obsolete, an error under TreatWarningsAsErrors),
  and no `ProjectReference` to the projects it runs.
- The same for every AppHost that shares the central versions.
- Client integrations (`Aspire.<Tech>.*`) have their own versions: take each one's latest stable. Community
  integrations may have a renamed successor (`CommunityToolkit.Aspire.Hosting.EventStore` → `.KurrentDB`).
- Keep the AppHost's TFM unless that Aspire version needs a newer one: moving it puts the newer SDK on everyone who
  runs `aspire run`.

## Adding projects

`dotnet sln <sln> add --include-references false <project>` for the AppHost and the tests, into the solution folders
the solution already uses (`--in-root` for a functional tests' own solution). Without the flag SDK 11 re-adds
referenced projects and can fail on a duplicate name. Then check `git diff` on the solution file: `dotnet sln add` can
rename or drop unrelated entries, a `.slnx`'s BOM, or the file's line endings (`file <sln>`: a CRLF rewrite looks empty
in a diff that ignores whitespace). Restore them by hand.

## Formatting

If the repo has an `.editorconfig`, run `dotnet format whitespace <tests csproj>` after copying, so the copies take its
indentation and charset. Then compare line endings with an existing source file (`file <x>.cs`): where a stale
`.editorconfig` disagrees with the repo (`crlf` in an LF repo), keep the repo's.
