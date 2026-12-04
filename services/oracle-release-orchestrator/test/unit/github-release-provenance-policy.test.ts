import {describe,expect,it} from "@jest/globals";
import {assertAttestationVerifierHelp,bindVerifiedReleaseStatement} from "../../src/github-release-provenance-policy.js";

describe("attestation verifier help",()=>{
  const flags=[
    "      --cert-identity string",
    "      --source-ref string",
    "      --source-digest string",
    "      --format string",
  ];
  it.each(["[=true|false]   Fail verification for attestations generated on self-hosted runners","\tFail verification for attestations generated on self-hosted runners",""])(
    "accepts a boolean option without a literal space after its name (%j)",(tail)=>{
      expect(()=>assertAttestationVerifierHelp([...flags,"      --deny-self-hosted-runners"+tail].join("\n")))
        .not.toThrow();
    },
  );
  it.each(["See --deny-self-hosted-runners for details","      --deny-self-hosted-runners-extra","      --deny-self-hosted-runners[=true|false]-extra"])(
    "rejects help that doesn't declare the exact required flag (%j)",(line)=>{
      expect(()=>assertAttestationVerifierHelp([...flags,line].join("\n")))
        .toThrow("ORACLE_RELEASE_PROVENANCE_VERIFIER_INCOMPATIBLE");
    },
  );
});

function fixture(){
  const sha="a".repeat(40), tag="v1.1.0-beta.208-connector.1";
  const operationId="11111111-2222-4333-8444-555555555555";
  const assets=["windows-x64.zip","linux-x64.tar.gz","linux-arm64.tar.gz",
    "linux-amd64.deb","linux-arm64.deb"].map((suffix,index)=>({
    name:`${tag}-${suffix}`,sha256:String(index+1).repeat(64),
  }));
  const input={runId:77,commitSha:sha,tag,operationId,runTitle:`mcp-release-${operationId}`,assets};
  const certificate={
    subjectAlternativeName:"https://github.com/iFael/mcp-access-stack/.github/workflows/release.yml@refs/heads/main",
    sourceRepositoryDigest:sha,
    runInvocationURI:"https://github.com/iFael/mcp-access-stack/actions/runs/77/attempts/1",
  };
  const statement={predicateType:"https://slsa.dev/provenance/v1",
    subject:assets.map(asset=>({name:"release-assets/"+asset.name,digest:{sha256:asset.sha256}}))};
  return {input,certificate,statement,result:[{verificationResult:{signature:{certificate},statement}}]};
}
describe("provenance policy after cryptographic verification",()=>{
  it("binds the exact signed run and five package digests to the operation",()=>{
    const f=fixture();
    expect(bindVerifiedReleaseStatement(f.input,f.result)).toEqual({
      operationId:f.input.operationId,verifiedStatementSha256:expect.stringMatching(/^[a-f0-9]{64}$/),
      assetDigestSha256:expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });
  it.each([
    ["a foreign signer",(f:ReturnType<typeof fixture>)=>{f.certificate.subjectAlternativeName="https://github.com/other/repo/.github/workflows/release.yml@refs/heads/main";}],
    ["a different source commit",(f:ReturnType<typeof fixture>)=>{f.certificate.sourceRepositoryDigest="b".repeat(40);}],
    ["a different run attempt",(f:ReturnType<typeof fixture>)=>{f.certificate.runInvocationURI=f.certificate.runInvocationURI.replace("/attempts/1","/attempts/2");}],
    ["a different operation title",(f:ReturnType<typeof fixture>)=>{f.input.runTitle+="extra";}],
    ["a substituted package",(f:ReturnType<typeof fixture>)=>{f.statement.subject[0]!.digest.sha256="f".repeat(64);}],
    ["a duplicate subject",(f:ReturnType<typeof fixture>)=>{f.statement.subject[4]=f.statement.subject[0]!;}],
    ["an unlisted subject",(f:ReturnType<typeof fixture>)=>{f.statement.subject[0]!.name="other-package.zip";}],
  ])("rejects %s",(_label,change)=>{
    const f=fixture();
    change(f);
    expect(()=>bindVerifiedReleaseStatement(f.input,f.result)).toThrow("ORACLE_RELEASE_PROVENANCE_UNVERIFIED");
  });
  it("rejects checksum-only data",()=>{
    const f=fixture();
    expect(()=>bindVerifiedReleaseStatement(f.input,f.statement)).toThrow("ORACLE_RELEASE_PROVENANCE_UNVERIFIED");
  });
});
