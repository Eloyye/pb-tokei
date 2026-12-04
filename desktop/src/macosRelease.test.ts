import { describe, expect, it } from "vitest";
import { parseStandaloneRuntimeManifest } from "./localLaunch.js";
import {
  buildCodesignArgs,
  buildDmgFilename,
  buildHdiutilCreateArgs,
  buildNotarytoolArgs,
  buildStandaloneRuntimeManifest,
  classifySigningTarget,
  findInvalidBundleSymlinks,
  formatSha256File,
  isMachOBuffer,
  MACOS_APP_NAME,
  normalizeTargetArch,
  parseNonPortableDylibDeps,
  parseNotarytoolOutput,
  parsePackageDmgCliArgs,
  resolveNotarizationConfig,
  resolveSigningConfig,
  selectInstalledPythonDir,
  sortSigningTargets,
} from "./macosRelease.js";

describe("macosRelease constants and arch normalization", () => {
  it("exports macOS app name constant", () => {
    expect(MACOS_APP_NAME).toBe("pb-tokei");
  });

  it("normalizes arm64 and x64 aliases and rejects unknown architectures", () => {
    expect(normalizeTargetArch("arm64")).toEqual({ electronArch: "arm64", uvArch: "aarch64" });
    expect(normalizeTargetArch("AARCH64")).toEqual({ electronArch: "arm64", uvArch: "aarch64" });
    expect(normalizeTargetArch("x64")).toEqual({ electronArch: "x64", uvArch: "x86_64" });
    expect(normalizeTargetArch("x86_64")).toEqual({ electronArch: "x64", uvArch: "x86_64" });
    expect(normalizeTargetArch("amd64")).toEqual({ electronArch: "x64", uvArch: "x86_64" });
    expect(() => normalizeTargetArch("ia32")).toThrow(/Unsupported macOS target architecture/);
  });
});

describe("isMachOBuffer", () => {
  it("recognizes 32-bit, 64-bit, and 64-bit fat Mach-O headers", () => {
    expect(isMachOBuffer(Uint8Array.from([0xfe, 0xed, 0xfa, 0xce]))).toBe(true);
    expect(isMachOBuffer(Uint8Array.from([0xce, 0xfa, 0xed, 0xfe]))).toBe(true);
    expect(isMachOBuffer(Uint8Array.from([0xfe, 0xed, 0xfa, 0xcf]))).toBe(true);
    expect(isMachOBuffer(Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe]))).toBe(true);
    expect(isMachOBuffer(Uint8Array.from([0xca, 0xfe, 0xba, 0xbf]))).toBe(true);
    expect(isMachOBuffer(Uint8Array.from([0xbf, 0xba, 0xfe, 0xca]))).toBe(true);
  });

  it("distinguishes 32-bit universal Mach-O binaries from Java class files", () => {
    const universalTwoArchBE = Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02]);
    const universalTwoArchLE = Uint8Array.from([0xbe, 0xba, 0xfe, 0xca, 0x02, 0x00, 0x00, 0x00]);
    const java8Class = Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x34]);
    const java21Class = Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]);
    const zeroArchFat = Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x00]);
    const truncatedFat = Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00]);

    expect(isMachOBuffer(universalTwoArchBE)).toBe(true);
    expect(isMachOBuffer(universalTwoArchLE)).toBe(true);
    expect(isMachOBuffer(java8Class)).toBe(false);
    expect(isMachOBuffer(java21Class)).toBe(false);
    expect(isMachOBuffer(zeroArchFat)).toBe(false);
    expect(isMachOBuffer(truncatedFat)).toBe(false);
  });

  it("rejects short buffers, ELF binaries, and scripts", () => {
    expect(isMachOBuffer(Uint8Array.from([0xcf, 0xfa, 0xed]))).toBe(false);
    expect(isMachOBuffer(Uint8Array.from([0x7f, 0x45, 0x4c, 0x46]))).toBe(false);
    expect(isMachOBuffer(new TextEncoder().encode("#!/usr/bin/env python3\n"))).toBe(false);
  });
});

describe("resolveSigningConfig", () => {
  it("returns adhoc mode when signing is optional and no identity is set", () => {
    expect(resolveSigningConfig({}, { requireSigning: false })).toEqual({ mode: "adhoc" });
  });

  it("returns developer_id mode with optional keychain when identity is provided", () => {
    expect(
      resolveSigningConfig(
        {
          APPLE_SIGNING_IDENTITY: "Developer ID Application: Example (TEAMID)",
          APPLE_KEYCHAIN_PATH: "/tmp/release.keychain-db",
        },
        { requireSigning: true },
      ),
    ).toEqual({
      mode: "developer_id",
      identity: "Developer ID Application: Example (TEAMID)",
      keychainPath: "/tmp/release.keychain-db",
    });
  });

  it("throws when signing is required but APPLE_SIGNING_IDENTITY is absent", () => {
    expect(() =>
      resolveSigningConfig({ APPLE_SIGNING_IDENTITY: "   " }, { requireSigning: true }),
    ).toThrow(/APPLE_SIGNING_IDENTITY/);
  });
});

describe("resolveNotarizationConfig", () => {
  it("skips notarization when not required", () => {
    expect(resolveNotarizationConfig({}, { requireNotarize: false, signingMode: "adhoc" })).toEqual(
      { mode: "skip" },
    );
  });

  it("rejects notarization without developer_id signing", () => {
    expect(() =>
      resolveNotarizationConfig(
        { APPLE_NOTARY_KEYCHAIN_PROFILE: "notary-profile" },
        { requireNotarize: true, signingMode: "adhoc" },
      ),
    ).toThrow(/Developer ID signing/);
  });

  it("resolves api_key, keychain_profile, and apple_id modes", () => {
    expect(
      resolveNotarizationConfig(
        {
          APPLE_API_KEY_PATH: "/tmp/AuthKey.p8",
          APPLE_API_KEY_ID: "KEY123",
          APPLE_API_ISSUER: "issuer-uuid",
        },
        { requireNotarize: true, signingMode: "developer_id" },
      ),
    ).toEqual({
      mode: "api_key",
      keyPath: "/tmp/AuthKey.p8",
      keyId: "KEY123",
      issuer: "issuer-uuid",
    });

    expect(
      resolveNotarizationConfig(
        {
          APPLE_NOTARY_KEYCHAIN_PROFILE: "pb-tokei-notary",
          APPLE_KEYCHAIN_PATH: "/tmp/build.keychain-db",
        },
        { requireNotarize: true, signingMode: "developer_id" },
      ),
    ).toEqual({
      mode: "keychain_profile",
      profile: "pb-tokei-notary",
      keychainPath: "/tmp/build.keychain-db",
    });

    const sampleToken = ["example", "notary", "token"].join("-");
    expect(
      resolveNotarizationConfig(
        {
          APPLE_ID: "dev@example.com",
          APPLE_TEAM_ID: "TEAM123",
          APPLE_APP_SPECIFIC_PASSWORD: sampleToken,
        },
        { requireNotarize: true, signingMode: "developer_id" },
      ),
    ).toEqual({
      mode: "apple_id",
      appleId: "dev@example.com",
      teamId: "TEAM123",
      password: sampleToken,
    });
  });

  it("rejects missing or partial notarization credentials", () => {
    expect(() =>
      resolveNotarizationConfig({}, { requireNotarize: true, signingMode: "developer_id" }),
    ).toThrow(/no credentials were provided/);

    expect(() =>
      resolveNotarizationConfig(
        { APPLE_API_KEY_PATH: "/tmp/AuthKey.p8", APPLE_API_KEY_ID: "KEY123" },
        { requireNotarize: true, signingMode: "developer_id" },
      ),
    ).toThrow(/APPLE_API_ISSUER/);

    expect(() =>
      resolveNotarizationConfig(
        { APPLE_ID: "dev@example.com", APPLE_TEAM_ID: "TEAM123" },
        { requireNotarize: true, signingMode: "developer_id" },
      ),
    ).toThrow(/APPLE_APP_SPECIFIC_PASSWORD/);
  });
});

describe("classifySigningTarget and sortSigningTargets", () => {
  it("assigns minimal entitlements by target role", () => {
    expect(classifySigningTarget("", true).entitlementKind).toBe("app");
    expect(classifySigningTarget("Contents/MacOS/pb-tokei", false).entitlementKind).toBe("app");
    expect(
      classifySigningTarget("Contents/Frameworks/pb-tokei Helper (Renderer).app", true)
        .entitlementKind,
    ).toBe("app");
    expect(
      classifySigningTarget("Contents/Frameworks/pb-tokei Helper (Plugin).app", true)
        .entitlementKind,
    ).toBe("plugin_helper");
    expect(
      classifySigningTarget(
        "Contents/Frameworks/pb-tokei Helper (Plugin).app/Contents/MacOS/pb-tokei Helper (Plugin)",
        false,
      ).entitlementKind,
    ).toBe("plugin_helper");
    expect(
      classifySigningTarget("Contents/Resources/backend/python/bin/python3.15", false)
        .entitlementKind,
    ).toBe("python_executable");
    expect(
      classifySigningTarget("Contents/Resources/backend/python/lib/libpython3.15.dylib", false)
        .entitlementKind,
    ).toBe("library");
    expect(
      classifySigningTarget(
        "Contents/Resources/backend/python/lib/python3.15/site-packages/duckdb/duckdb.cpython-315-darwin.so",
        false,
      ).entitlementKind,
    ).toBe("library");
    expect(
      classifySigningTarget("Contents/Frameworks/Electron Framework.framework", true)
        .entitlementKind,
    ).toBe("library");
  });

  it("sorts nested files, libraries, frameworks, helpers, main binary, and app bundle inside-out", () => {
    const unsorted = [
      classifySigningTarget("", true),
      classifySigningTarget("Contents/MacOS/pb-tokei", false),
      classifySigningTarget("Contents/Frameworks/pb-tokei Helper (Plugin).app", true),
      classifySigningTarget("Contents/Frameworks/Electron Framework.framework", true),
      classifySigningTarget(
        "Contents/Frameworks/pb-tokei Helper (Plugin).app/Contents/MacOS/pb-tokei Helper (Plugin)",
        false,
      ),
      classifySigningTarget(
        "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
        false,
      ),
      classifySigningTarget("Contents/Resources/backend/python/bin/python3.15", false),
      classifySigningTarget("Contents/Resources/backend/python/lib/libpython3.15.dylib", false),
      classifySigningTarget(
        "Contents/Resources/backend/python/lib/python3.15/site-packages/numpy/_core.so",
        false,
      ),
    ];

    const sortedPaths = sortSigningTargets(unsorted).map((target) => target.relativeToApp);
    expect(sortedPaths).toEqual([
      "Contents/Resources/backend/python/lib/python3.15/site-packages/numpy/_core.so",
      "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
      "Contents/Resources/backend/python/lib/libpython3.15.dylib",
      "Contents/Resources/backend/python/bin/python3.15",
      "Contents/Frameworks/pb-tokei Helper (Plugin).app/Contents/MacOS/pb-tokei Helper (Plugin)",
      "Contents/Frameworks/Electron Framework.framework",
      "Contents/Frameworks/pb-tokei Helper (Plugin).app",
      "Contents/MacOS/pb-tokei",
      "",
    ]);
  });
});

describe("codesign, notarytool, DMG, dylib audit, and sha256 helpers", () => {
  it("builds codesign args for Developer ID and ad-hoc signing", () => {
    expect(
      buildCodesignArgs({
        signing: {
          mode: "developer_id",
          identity: "Developer ID Application: Example (TEAM)",
          keychainPath: "/tmp/ci.keychain-db",
        },
        entitlementsPath: "/repo/desktop/build/entitlements.mac.plist",
        targetPaths: ["/out/pb-tokei.app"],
      }),
    ).toEqual([
      "--force",
      "--sign",
      "Developer ID Application: Example (TEAM)",
      "--options",
      "runtime",
      "--timestamp",
      "--keychain",
      "/tmp/ci.keychain-db",
      "--entitlements",
      "/repo/desktop/build/entitlements.mac.plist",
      "/out/pb-tokei.app",
    ]);

    expect(
      buildCodesignArgs({
        signing: { mode: "adhoc" },
        targetPaths: ["/out/a.dylib", "/out/b.dylib"],
      }),
    ).toEqual(["--force", "--sign", "-", "--timestamp=none", "/out/a.dylib", "/out/b.dylib"]);

    expect(
      buildCodesignArgs({
        signing: {
          mode: "developer_id",
          identity: "Developer ID Application: Example (TEAM)",
          keychainPath: null,
        },
        hardenedRuntime: false,
        targetPaths: ["/out/pb-tokei-0.3.0-darwin-arm64.dmg"],
      }),
    ).toEqual([
      "--force",
      "--sign",
      "Developer ID Application: Example (TEAM)",
      "--timestamp",
      "/out/pb-tokei-0.3.0-darwin-arm64.dmg",
    ]);
  });

  it("builds notarytool args for all credential modes and parses JSON output", () => {
    expect(
      buildNotarytoolArgs("/tmp/pb-tokei.zip", {
        mode: "api_key",
        keyPath: "/tmp/key.p8",
        keyId: "K1",
        issuer: "I1",
      }),
    ).toEqual([
      "notarytool",
      "submit",
      "/tmp/pb-tokei.zip",
      "--key",
      "/tmp/key.p8",
      "--key-id",
      "K1",
      "--issuer",
      "I1",
      "--wait",
      "--output-format",
      "json",
    ]);

    expect(
      buildNotarytoolArgs("/tmp/pb-tokei.dmg", {
        mode: "keychain_profile",
        profile: "notary-prof",
        keychainPath: "/tmp/ci.keychain-db",
      }),
    ).toEqual([
      "notarytool",
      "submit",
      "/tmp/pb-tokei.dmg",
      "--keychain-profile",
      "notary-prof",
      "--keychain",
      "/tmp/ci.keychain-db",
      "--wait",
      "--output-format",
      "json",
    ]);

    expect(
      buildNotarytoolArgs("/tmp/pb-tokei.dmg", {
        mode: "apple_id",
        appleId: "a@b.com",
        teamId: "T1",
        password: "pw",
      }),
    ).toEqual([
      "notarytool",
      "submit",
      "/tmp/pb-tokei.dmg",
      "--apple-id",
      "a@b.com",
      "--team-id",
      "T1",
      "--password",
      "pw",
      "--wait",
      "--output-format",
      "json",
    ]);

    expect(
      parseNotarytoolOutput(
        JSON.stringify({ id: "sub-123", status: "Accepted", message: "Processing complete" }),
      ),
    ).toEqual({ ok: true, id: "sub-123" });

    expect(
      parseNotarytoolOutput(
        JSON.stringify({ id: "sub-456", status: "Invalid", message: "Unsigned binary" }),
      ),
    ).toEqual({
      ok: false,
      id: "sub-456",
      status: "Invalid",
      message: "Unsigned binary",
    });

    expect(parseNotarytoolOutput("not-json").ok).toBe(false);
  });

  it("formats DMG filenames, hdiutil args, and sha256 checksum files", () => {
    expect(buildDmgFilename("0.3.0", "arm64")).toBe("pb-tokei-0.3.0-darwin-arm64.dmg");
    expect(buildDmgFilename("0.3.0", "x64")).toBe("pb-tokei-0.3.0-darwin-x64.dmg");

    expect(
      buildHdiutilCreateArgs({
        volumeName: "pb-tokei",
        srcFolder: "/tmp/dmg-stage",
        outputDmgPath: "/out/pb-tokei-0.3.0-darwin-arm64.dmg",
      }),
    ).toEqual([
      "create",
      "-volname",
      "pb-tokei",
      "-srcfolder",
      "/tmp/dmg-stage",
      "-ov",
      "-format",
      "UDZO",
      "/out/pb-tokei-0.3.0-darwin-arm64.dmg",
    ]);

    const digest = "A".repeat(64);
    expect(formatSha256File(digest, "/out/pb-tokei-0.3.0-darwin-arm64.dmg")).toBe(
      `${"a".repeat(64)}  pb-tokei-0.3.0-darwin-arm64.dmg\n`,
    );
    expect(() => formatSha256File("not-hex", "pb-tokei.dmg")).toThrow(/Invalid SHA-256/);
  });

  it("flags host-specific dylib links while ignoring self-ID and portable macOS paths", () => {
    const otoolD = `/app/backend/libfoo.dylib:\n/opt/homebrew/opt/foo/lib/libfoo.dylib\n`;
    const otoolL = [
      "/app/backend/libfoo.dylib:",
      "\t/opt/homebrew/opt/foo/lib/libfoo.dylib (compatibility version 1.0.0, current version 1.0.0)",
      "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)",
      "\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0, current version 3302.1.400)",
      "\t@rpath/libpython3.15.dylib (compatibility version 3.15.0, current version 3.15.0)",
      "\t@loader_path/libbar.dylib (compatibility version 1.0.0, current version 1.0.0)",
      "\t@executable_path/../lib/libbaz.dylib (compatibility version 1.0.0, current version 1.0.0)",
      "\t/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib (compatibility version 3.0.0, current version 3.0.0)",
      "\t/usr/local/lib/libzstd.1.dylib (compatibility version 1.0.0, current version 1.5.5)",
      "\t/Users/builder/venv/lib/libbad.dylib (compatibility version 0.0.0, current version 0.0.0)",
      "\t/Library/Frameworks/Python.framework/Versions/3.15/Python (compatibility version 3.15.0, current version 3.15.0)",
      "\t/nix/store/abc-zlib/lib/libz.dylib (compatibility version 1.0.0, current version 1.0.0)",
    ].join("\n");

    expect(parseNonPortableDylibDeps("/app/backend/libfoo.dylib", otoolL, otoolD)).toEqual([
      "/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib",
      "/usr/local/lib/libzstd.1.dylib",
      "/Users/builder/venv/lib/libbad.dylib",
      "/Library/Frameworks/Python.framework/Versions/3.15/Python",
      "/nix/store/abc-zlib/lib/libz.dylib",
    ]);
  });

  it("rejects absolute or escaping symlinks while allowing internal relative links", () => {
    const root = "/tmp/pb-tokei.app/Contents/Resources/backend";
    const invalid = findInvalidBundleSymlinks(root, [
      {
        linkPath: `${root}/python/bin/python3`,
        target: "python3.15",
      },
      {
        linkPath: `${root}/python/bin/python`,
        target: "/tmp/.standalone-stage/backend/python/bin/python3.15",
      },
      {
        linkPath: `${root}/python/bin/escape`,
        target: "../../../../bin/sh",
      },
    ]);

    expect(invalid).toEqual([
      {
        linkPath: `${root}/python/bin/python`,
        target: "/tmp/.standalone-stage/backend/python/bin/python3.15",
        reason: "symlink target must be relative inside the bundle",
      },
      {
        linkPath: `${root}/python/bin/escape`,
        target: "../../../../bin/sh",
        reason: "symlink target escapes the bundle root",
      },
    ]);
  });

  it("round-trips standalone runtime manifests between producer and parser", () => {
    const built = buildStandaloneRuntimeManifest({ version: "0.3.0", arch: "arm64" });
    expect(parseStandaloneRuntimeManifest(JSON.parse(JSON.stringify(built)))).toEqual(built);
    expect(() => buildStandaloneRuntimeManifest({ version: " ", arch: "arm64" })).toThrow(
      /Invalid standalone runtime version/,
    );
  });

  it("selects the highest installed CPython patch numerically instead of lexicographically", () => {
    expect(
      selectInstalledPythonDir(
        [
          "cpython-3.15.10-macos-aarch64-none",
          "cpython-3.15.9-macos-aarch64-none",
          "cpython-3.15.2-macos-aarch64-none",
          "cpython-3.15.12-macos-x86_64-none",
          "cpython-3.14.99-macos-aarch64-none",
        ],
        "3.15",
        "aarch64",
      ),
    ).toBe("cpython-3.15.10-macos-aarch64-none");

    expect(selectInstalledPythonDir(["cpython-3.14.2-macos-aarch64-none"], "3.15", "aarch64")).toBe(
      null,
    );
  });

  it("parses package-dmg CLI flags and rejects invalid or unknown options", () => {
    const defaults = { arch: "arm64", outDir: "/repo/desktop/out" };
    expect(parsePackageDmgCliArgs([], defaults)).toEqual({
      arch: "arm64",
      sign: false,
      notarize: false,
      skipFrontendBuild: false,
      outDir: "/repo/desktop/out",
      help: false,
    });

    expect(
      parsePackageDmgCliArgs(
        [
          "--",
          "--arch",
          "x64",
          "--sign",
          "--notarize",
          "--skip-frontend-build",
          "--out-dir=/tmp/out",
        ],
        defaults,
      ),
    ).toEqual({
      arch: "x64",
      sign: true,
      notarize: true,
      skipFrontendBuild: true,
      outDir: "/tmp/out",
      help: false,
    });

    expect(parsePackageDmgCliArgs(["--help"], defaults).help).toBe(true);
    expect(() => parsePackageDmgCliArgs(["--arch"], defaults)).toThrow(/--arch requires a value/);
    expect(() => parsePackageDmgCliArgs(["--arch="], defaults)).toThrow(/--arch requires a value/);
    expect(() => parsePackageDmgCliArgs(["--out-dir"], defaults)).toThrow(
      /--out-dir requires a directory path/,
    );
    expect(() => parsePackageDmgCliArgs(["--bogus"], defaults)).toThrow(/Unknown option: --bogus/);
  });
});
