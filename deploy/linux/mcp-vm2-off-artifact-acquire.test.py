import importlib.util,pathlib,tempfile,unittest,zipfile,hashlib,io
_path=pathlib.Path(__file__).with_name("mcp-vm2-off-artifact-acquire.py")
_spec=importlib.util.spec_from_file_location("off_acquire",_path)
m=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(m)

class ArtifactAcquisition(unittest.TestCase):
    def test_url_only_authenticated_official_https_location(self):
        self.assertEqual(m.safe_url("https://example.blob.core.windows.net/artifact.zip?sig=fixture"),
                         ("example.blob.core.windows.net","/artifact.zip?sig=fixture"))
        for bad in ("http://example.blob.core.windows.net/a?sig=x","https://127.0.0.1/a?sig=x",
                    "https://example.blob.core.windows.net.evil.test/a?sig=x","https://u@example.blob.core.windows.net/a?sig=x",
                    "https://example.blob.core.windows.net:8080/a?sig=x","https://example.blob.core.windows.net/a",
                    "https://example.blob.core.windows.net/a?sig=x#fragment","https://example.blob.core.windows.net/a?sig=x\n"):
            with self.assertRaises((m.Refused,ValueError)):m.safe_url(bad)
    def test_public_unicast_floor_matches_browser_egress(self):
        for bad in ("168.63.129.16","169.254.169.254","100.64.0.1","224.0.0.1","239.1.1.1","::ffff:8.8.8.8","2002:0808:0808::1","2001:db8::1","fe80::1%eth0"):
            self.assertFalse(m.public_unicast(bad))
        self.assertTrue(m.public_unicast("8.8.8.8"));self.assertTrue(m.public_unicast("2607:f8b0::1"))
    def test_three_exact_members_hashes_and_no_extra_path(self):
        source="a"*40
        files={"mcp-vm2-browser-only-off.manifest.json":b"manifest","mcp-vm2-browser-only-off.manifest.bundle.json":b"bundle",
               "mcp-vm2-browser-only-off-"+source+".tar.gz":b"archive"}
        a={"sourceCommit":source,"manifestSha256":hashlib.sha256(b"manifest").hexdigest(),
            "bundleSha256":hashlib.sha256(b"bundle").hexdigest(),"archiveSha256":hashlib.sha256(b"archive").hexdigest(),"archiveLength":7}
        with tempfile.TemporaryDirectory() as folder:
            d=pathlib.Path(folder);p=d/"p.zip";out=d/"out";out.mkdir()
            with zipfile.ZipFile(p,"w") as z:
                for k,v in files.items():z.writestr(k,v)
            m.extract_verified_members(p,out,a)
            self.assertEqual({x.name:x.read_bytes() for x in out.iterdir()},files)
            with zipfile.ZipFile(p,"a") as z:z.writestr("../other",b"x")
            other=d/"other";other.mkdir()
            with self.assertRaises(m.Refused):m.extract_verified_members(p,other,a)
            self.assertEqual(list(other.iterdir()),[])
            # Actual signed stock name only; the previous double-json alias
            # must be refused before any member is extracted.
            alias=d/"alias.zip"
            with zipfile.ZipFile(alias,"w") as z:
                for k,v in files.items():
                    z.writestr(k.replace(".manifest.bundle.json",".manifest.json.bundle.json"),v)
            with self.assertRaises(m.Refused):m.extract_verified_members(alias,other,a)
            self.assertEqual(list(other.iterdir()),[])
if __name__=="__main__":unittest.main()
