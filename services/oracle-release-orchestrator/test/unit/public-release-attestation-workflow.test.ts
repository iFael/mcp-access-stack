import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "@jest/globals";

const yaml=readFileSync(new URL("../../../../.github/workflows/release.yml",import.meta.url),"utf8");
const hashStep="      - name: Hash the exact typed public release package set";
const signStep="      - name: Attest exact typed public release packages";
const publishStep="      - name: Publish immutable GitHub Release";
const script=yaml.slice(yaml.indexOf(hashStep),yaml.indexOf(signStep))
  .split("        run: |\n")[1]?.trimEnd().replace(/^ {10}/gmu,"")??"";
const tag="v1.1.0-beta.208-connector.1";
const packages=["windows-x64.zip","linux-x64.tar.gz","linux-arm64.tar.gz","linux-amd64.deb","linux-arm64.deb"]
  .map(suffix=>tag+"-"+suffix);

it("signs only the typed release, after hashing and before publication",()=>{
  expect(yaml.indexOf(hashStep)).toBeGreaterThan(0);
  expect(yaml.indexOf(signStep)).toBeGreaterThan(yaml.indexOf(hashStep));
  expect(yaml.indexOf(publishStep)).toBeGreaterThan(yaml.indexOf(signStep));
  const attestation=yaml.slice(yaml.indexOf(signStep),yaml.indexOf(publishStep));
  expect(attestation).toContain("github.event_name == 'workflow_dispatch' && inputs.release_mode == 'build_publish'");
  expect(attestation).toMatch(/actions\/attest@[a-f0-9]{40}/u);
  expect(attestation).toContain("subject-checksums:");
});

it("isolates provenance verification from releases and deploys",()=>{
  const proof=yaml.slice(yaml.indexOf("  verify-provenance:"),yaml.indexOf("  signing-preflight:"));
  expect(proof).toContain("inputs.release_mode == 'verify_provenance' && github.ref == 'refs/heads/main'");
  expect(proof).toContain('[[ "$VALIDATION_TAG" == "provenance-proof" ]]');
  expect(proof).toContain('"$GITHUB_SHA" == "$EXPECTED_MAIN_SHA"');
  expect(proof).toContain('"$GITHUB_RUN_ATTEMPT" == "1"');
  expect(proof).toMatch(/actions\/attest@[a-f0-9]{40}/u);
  expect(proof).toContain("subject-path: provenance-proof.txt");
  expect(yaml).toContain("mcp-provenance-proof-{0}");
  expect(proof).not.toMatch(/contents: write|secrets\.|gh release|wrangler/u);
  expect(yaml.slice(yaml.indexOf("  signing-preflight:"),yaml.indexOf("  metadata:")))
    .toContain("inputs.release_mode != 'verify_provenance'");
  expect(yaml.slice(yaml.indexOf("  publish:"))).toContain("inputs.release_mode != 'verify_provenance'");
});

const linuxTest=process.platform==="linux"?it:it.skip;
linuxTest("hashes all five real fixture files and refuses a wrong or multi-line sidecar",()=>{
  expect(script).not.toBe("");
  const dir=mkdtempSync(join(tmpdir(),"mcp-attest-test-"));
  try{
    const assets=join(dir,"release-assets");
    mkdirSync(assets);
    for(const [index,name] of packages.entries()){
      const data="public-provenance-test-"+index;
      const sha=createHash("sha256").update(data).digest("hex");
      writeFileSync(join(assets,name),data);
      writeFileSync(join(assets,name+".sha256"),sha+" *"+name+(index===0?"\r\n":"\n"));
    }
    const hash=()=>execFileSync("/bin/bash",["-c",script],{
      cwd:dir,env:{PATH:"/usr/bin:/bin",RELEASE_TAG:tag,RUNNER_TEMP:dir},timeout:5000,
    });
    hash();
    const rows=readFileSync(join(dir,"mcp-release-provenance.sha256"),"utf8").trimEnd().split("\n");
    expect(rows.map(line=>line.slice(66))).toEqual(packages);
    writeFileSync(join(assets,packages[0]!+".sha256"),rows[0]+"\n"+rows[1]+"\n");
    expect(hash).toThrow();
    writeFileSync(join(assets,packages[0]!+".sha256"),rows[1]+"\n");
    expect(hash).toThrow();
  }finally{rmSync(dir,{recursive:true,force:true});}
});
