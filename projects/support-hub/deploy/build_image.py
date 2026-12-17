"""Pack a static Go server and CA certificates into a Docker/OCI archive."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import ssl
import struct
import tarfile
import uuid


BIN = Path(__file__).resolve().parent / "bin"
TAG = "support-hub:1.0.0"
OCI = "application/vnd.oci.image."
PLATFORM = {"architecture": "amd64", "os": "linux"}
CA_PATH = "etc/ssl/certs/ca-certificates.crt"


def check(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def blob(ref):
    return "blobs/" + ref["digest"].replace(":", "/")


def encode(obj):
    return json.dumps(obj, separators=(",", ":"), sort_keys=True).encode()


def inputs(binary, certs):
    check(len(binary) >= 64 and binary[:7] == b"\x7fELF\x02\x01\x01",
          "Expected a little-endian ELF64 binary")
    typ, arch = struct.unpack_from("<HH", binary, 16)
    check(typ in (2, 3) and arch == 62 and binary[7] in (0, 3), "Expected Linux amd64 ELF")
    offset, = struct.unpack_from("<Q", binary, 32)
    size, count = struct.unpack_from("<HH", binary, 54)
    check(size >= 56 and count and offset + count * size <= len(binary), "Invalid ELF header")
    headers = [struct.unpack_from("<IIQQQQQQ", binary, offset + i * size) for i in range(count)]
    check(any(h[0] == 1 and h[1] & 1 for h in headers), "Missing executable segment")
    check(all(h[2] + h[5] <= len(binary) for h in headers), "Truncated executable")
    check(all(h[0] != 3 for h in headers), "Recompile with CGO_ENABLED=0 for scratch")
    # Keep only validated certificates. Do not embed comments or other PEM objects.
    blocks = re.findall(b"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", certs, re.S)
    check(blocks and b"PRIVATE KEY" not in certs, "Expected a PEM CA bundle without private keys")
    pem = b"\n".join(block.replace(b"\r\n", b"\n") for block in blocks) + b"\n"
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.load_verify_locations(cadata=pem.decode("ascii"))
    check(ctx.cert_store_stats()["x509_ca"] > 0, "No CA certificates found")
    return {"support-hub": (binary, 0o555), CA_PATH: (pem, 0o444)}


def make_tar(stream, files, directories=()):
    with tarfile.open(fileobj=stream, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for folder in directories:
            member = tarfile.TarInfo(folder)
            member.type = tarfile.DIRTYPE
            member.mode = 0o755
            tar.addfile(member)
        for name, (data, mode) in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = mode
            tar.addfile(member, io.BytesIO(data))


def pack(stream, files):
    layer = io.BytesIO()
    make_tar(layer, files, ("etc", "etc/ssl", "etc/ssl/certs"))
    archive = {}

    def add(media, data):
        ref = {"mediaType": OCI + media, "digest": digest(data), "size": len(data)}
        archive[blob(ref)] = (data, 0o644)
        return ref

    rootfs = add("layer.v1.tar", layer.getvalue())
    cfg = add("config.v1+json", encode({
        **PLATFORM,
        "config": {
            "User": "65532:65532", "Entrypoint": ["/support-hub"],
            "Env": ["SUPPORT_ADDR=0.0.0.0:8080", "SUPPORT_DEMO=0"],
            "ExposedPorts": {"8080/tcp": {}}, "WorkingDir": "/",
        },
        "rootfs": {"type": "layers", "diff_ids": [rootfs["digest"]]},
        "history": [{"created_by": "COPY support-hub and public CA certificates"}],
    }))
    image = add("manifest.v1+json", encode({
        "schemaVersion": 2, "mediaType": OCI + "manifest.v1+json",
        "config": cfg, "layers": [rootfs],
    }))
    image["platform"] = PLATFORM
    image["annotations"] = {
        "io.containerd.image.name": "docker.io/library/" + TAG,
        "org.opencontainers.image.ref.name": TAG,
    }
    archive["oci-layout"] = (encode({"imageLayoutVersion": "1.0.0"}), 0o644)
    archive["index.json"] = (encode({"schemaVersion": 2, "manifests": [image]}), 0o644)
    archive["manifest.json"] = (encode([{
        "Config": blob(cfg), "Layers": [blob(rootfs)], "RepoTags": [TAG],
    }]), 0o644)
    make_tar(stream, archive, ("blobs", "blobs/sha256"))


def verify(stream, files):
    stream.seek(0)
    with tarfile.open(fileobj=stream, mode="r:") as tar:
        def read(name):
            return tar.extractfile(name).read()

        def load(ref):
            data = read(blob(ref))
            check(len(data) == ref["size"] and digest(data) == ref["digest"], "Bad blob digest")
            return data

        check(json.loads(read("oci-layout"))["imageLayoutVersion"] == "1.0.0", "Bad layout")
        ref, = json.loads(read("index.json"))["manifests"]
        image = json.loads(load(ref))
        cfg = json.loads(load(image["config"]))
        check(all(cfg[k] == v for k, v in PLATFORM.items()), "Wrong platform")
        rootfs, = image["layers"]
        layer = load(rootfs)
        check(cfg["rootfs"]["diff_ids"] == [digest(layer)], "Bad uncompressed layer digest")
        docker, = json.loads(read("manifest.json"))
        check(docker == {"Config": blob(image["config"]), "Layers": [blob(rootfs)],
                         "RepoTags": [TAG]}, "Docker and OCI descriptors differ")
        with tarfile.open(fileobj=io.BytesIO(layer), mode="r:") as fs:
            names = [entry.name for entry in fs if not entry.isdir()]
            check(sorted(names) == sorted(files), "Unexpected layer members")
            for name, (data, mode) in files.items():
                entry = fs.getmember(name)
                check(entry.isfile() and entry.mode == mode, "Bad file mode for " + name)
                check(fs.extractfile(entry).read() == data, "Layer content mismatch for " + name)
        return ref["digest"]


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--ca-file", required=True, type=Path)
    cli.add_argument("--binary", type=Path, default=BIN / "support-hub-linux-amd64")
    cli.add_argument("--output", type=Path, default=BIN / "support-hub-1.0.0-linux-amd64.tar")
    cli.add_argument("--force", action="store_true", help="Replace an earlier tar and checksum")
    args = cli.parse_args()
    out = args.output
    checksum = out.with_name(out.name + ".sha256")
    if out.suffix != ".tar" or out.resolve() in {args.binary.resolve(), args.ca_file.resolve()}:
        cli.error("Choose a separate .tar output")
    if not args.force and (out.exists() or checksum.exists()):
        cli.error("Output exists. Use --force to replace it.")
    files = inputs(args.binary.read_bytes(), args.ca_file.read_bytes())
    out.parent.mkdir(parents=True, exist_ok=True)
    # Stage next to the destination to inherit its normal Windows file ACLs.
    tmp = out.with_name("." + uuid.uuid4().hex + ".tar.tmp")
    stamp = tmp.with_suffix(".checksum")
    try:
        with tmp.open("x+b") as stream:
            pack(stream, files)
            manifest_digest = verify(stream, files)
            stream.seek(0)
            sha = hashlib.sha256(stream.read()).hexdigest()
        with stamp.open("xb") as stream:
            stream.write((sha + "  " + out.name + "\n").encode("utf-8"))
        os.replace(tmp, out)
        os.replace(stamp, checksum)
    finally:
        tmp.unlink(missing_ok=True)
        stamp.unlink(missing_ok=True)
    print("Verified", TAG, "linux/amd64", manifest_digest)
    print(sha, out)


if __name__ == "__main__":
    main()
