import {createHash} from "node:crypto";
import {readFile,stat} from "node:fs/promises";
import {dirname} from "node:path";
import {describe,expect,it,jest} from "@jest/globals";
import {
  ORACLE_PUBLIC_ARTIFACT_MAX_BYTES,ORACLE_PUBLIC_RELEASE_ASSET_SUFFIXES,
  type OraclePublicDistributionInspection,
} from "@mcp-access-stack/update-control-contract";
import {withStagedGitHubReleaseArtifact} from "../../src/github-release-artifact-staging.js";

const body="package bytes";
const token="a".repeat(40);
const tag="v1.2.3";
const observation:OraclePublicDistributionInspection={
  sourceCommitSha:"b".repeat(40),releaseTag:tag,workflowRunId:77,
  runTitle:"mcp-release-11111111-2222-4333-8444-555555555555",
  releasePublished:true,integrityVerified:true,verifiedAssetCount:5,
  assetInventorySha256:"d".repeat(64),artifactId:42,artifactSize:Buffer.byteLength(body),
  assets:ORACLE_PUBLIC_RELEASE_ASSET_SUFFIXES.map(suffix=>({
    name:tag+"-"+suffix,sha256:createHash("sha256").update(body).digest("hex"),
  })),
};

describe("verified local stage for the exact published GitHub package",()=>{
  it("checks actual bytes and the protected path, strips credentials on redirect and cleans up",async()=>{
    const fetchImpl=jest.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null,{status:302,headers:{
        location:"https://release-assets.githubusercontent.com/package",
      }}))
      .mockResolvedValueOnce(new Response(body,{headers:{"content-length":String(body.length)}}));
    let staged="";
    await expect(withStagedGitHubReleaseArtifact(observation,token,async path=>{
      staged=path;
      expect(await readFile(path,"utf8")).toBe(body);
      if(process.platform!=="win32"){
        expect((await stat(path)).mode&0o777).toBe(0o600);
        expect((await stat(dirname(path))).mode&0o777).toBe(0o700);
      }
      return "verified";
    },fetchImpl)).resolves.toBe("verified");
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization"))
      .toBe("Bearer "+token);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://api.github.com/repos/iFael/mcp-access-stack/releases/assets/42");
    expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).has("authorization")).toBe(false);
    expect(fetchImpl.mock.calls[1]?.[1]?.redirect).toBe("error");
    await expect(stat(dirname(staged))).rejects.toMatchObject({code:"ENOENT"});
  });

  it("cleans up when cryptographic verification rejects an otherwise valid download",async()=>{
    let staged="";
    const fetchImpl=jest.fn<typeof fetch>().mockResolvedValue(new Response(body));
    await expect(withStagedGitHubReleaseArtifact(observation,token,async path=>{
      staged=path;
      throw new Error("signature invalid");
    },fetchImpl)).rejects.toThrow("signature invalid");
    await expect(stat(dirname(staged))).rejects.toMatchObject({code:"ENOENT"});
  });

  it.each([
    ["tampered bytes",new Response(body.toUpperCase()),"ORACLE_PUBLIC_ARTIFACT_DIGEST_MISMATCH"],
    ["a longer stream",new Response(body+"x"),"ORACLE_PUBLIC_ARTIFACT_SIZE_MISMATCH"],
    ["a mismatched content length",new Response(body,{headers:{"content-length":"999"}}),
      "ORACLE_PUBLIC_ARTIFACT_RESPONSE_INVALID"],
    ["a foreign redirect",new Response(null,{status:302,headers:{location:"https://example.invalid/asset"}}),
      "ORACLE_PUBLIC_ARTIFACT_DOWNLOAD_FAILED"],
  ])("rejects %s before signature verification",async(_label,response,error)=>{
    const fetchImpl=jest.fn<typeof fetch>().mockResolvedValue(response);
    const verify=jest.fn(async()=>true);
    await expect(withStagedGitHubReleaseArtifact(observation,token,verify,fetchImpl)).rejects.toThrow(error);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
  });

  it("rejects an oversized or path-controlled observation before any download",async()=>{
    const fetchImpl=jest.fn<typeof fetch>();
    const verify=async()=>true;
    const oversized={...observation,artifactSize:ORACLE_PUBLIC_ARTIFACT_MAX_BYTES+1};
    const changed={...observation,assets:observation.assets.map(asset=>({...asset,name:"../"+asset.name}))};
    for(const observed of [oversized,changed]){
      await expect(withStagedGitHubReleaseArtifact(observed,token,verify,fetchImpl)).rejects.toThrow();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
