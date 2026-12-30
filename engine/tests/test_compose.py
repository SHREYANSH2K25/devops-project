import io
import tarfile

import pytest

from blackbox_engine import workspace
from blackbox_engine.compose import RELAY, Limits, sandbox_file
from blackbox_engine.outcome import Unclear

ENTRY = {"service": "web", "port": 80}


def app(root, **more):
    return {
        "services": {
            "web": {
                "build": {"context": str(root / "web"), "dockerfile": "Dockerfile"},
                "ports": [{"target": 80, "published": "8080"}],
                "restart": "unless-stopped",
                "mem_limit": "134217728",
                "networks": {"default": None},
                **more,
            },
            "order": {
                "image": "node",
                "depends_on": {"db": {"condition": "service_healthy"}},
                "environment": {"A": "1"},
                "extra_hosts": ["host.docker.internal=host-gateway"],
            },
            "db": {
                "image": "postgres",
                "container_name": "live-db",
                "volumes": [{"type": "volume", "source": "data", "target": "/data"}],
            },
        },
        "volumes": {"data": {"name": "demo-shop_data"}},
    }


def make(root, config=None, **options):
    return sandbox_file(config or app(root), "box-1", root, ENTRY, Limits(), **options)


def test_nothing_in_a_sandbox_can_touch_the_real_app(tmp_path):
    result = make(tmp_path, environment={"B": "2"})
    assert set(result["services"]) == {"web", "order", "db", RELAY}
    assert result["networks"]["inside"]["internal"] is True
    for name, service in result["services"].items():
        assert service["labels"] == {"blackbox": "true", "blackbox.sandbox": "box-1"}
        assert service["restart"] == "no"
        assert "extra_hosts" not in service and "container_name" not in service
        if name != RELAY:
            assert service["networks"] == ["inside"] and "ports" not in service
    assert result["services"][RELAY]["ports"] == ["127.0.0.1::8080"]
    assert result["services"]["web"]["build"]["labels"]["blackbox"] == "true"
    assert result["services"]["order"]["environment"] == {"A": "1", "B": "2"}
    # The live shop's volume has a fixed name, which must not be reused.
    labels = {"blackbox": "true", "blackbox.sandbox": "box-1"}
    assert result["volumes"] == {"data": {"labels": labels}}


def test_all_containers_together_stay_within_the_limits(tmp_path):
    services = make(tmp_path)["services"].values()
    assert sum(int(s["mem_limit"][:-1]) for s in services) <= 1024
    assert sum(s["cpus"] for s in services) <= 2.01


def test_a_small_group_brings_only_what_it_depends_on(tmp_path):
    assert set(make(tmp_path, keep={"web"})["services"]) == {"web", RELAY}
    assert set(make(tmp_path, keep={"web", "order"})["services"]) == {"web", "order", "db", RELAY}


@pytest.mark.parametrize(
    "setting",
    [
        {"privileged": True},
        {"network_mode": "host"},
        {"networks": {"other": None}},
        {"volumes": [{"type": "bind", "source": "/etc", "target": "/x"}]},
        {"volumes": [{"type": "npipe", "source": "docker", "target": "/x"}]},
        {"build": {"context": "/etc"}},
        {"build": {"context": "web", "network": "host"}},
    ],
)
def test_settings_a_sandbox_cannot_copy_safely_stop_the_experiment(tmp_path, setting):
    if "build" in setting:
        context = str(tmp_path / setting["build"]["context"])
        setting = {"build": {**setting["build"], "context": context}}
    with pytest.raises(Unclear) as problem:
        make(tmp_path, app(tmp_path, **setting))
    assert not problem.value.retryable


def test_volumes_outside_the_sandbox_are_refused(tmp_path):
    config = app(tmp_path)
    config["volumes"]["data"]["external"] = True
    with pytest.raises(Unclear):
        make(tmp_path, config)


def tar_of(files):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as tar:
        for name, content in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
    return data.getvalue()


def patch(path, old, new):
    return f"--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n-{old}\n+{new}\n".encode()


def new_file(path, line):
    return f"--- /dev/null\n+++ b/{path}\n@@ -0,0 +1 @@\n+{line}\n".encode()


SOURCE = tar_of({"shop/config.env": b"LIMIT=1\n"})


def test_patches_are_applied_in_order(tmp_path):
    first = patch("shop/config.env", "LIMIT=1", "LIMIT=2")
    second = patch("shop/config.env", "LIMIT=2", "LIMIT=3")
    workspace.create(tmp_path / "a", SOURCE, [(1, first), (2, second)])
    assert (tmp_path / "a/shop/config.env").read_bytes() == b"LIMIT=3\n"


def test_a_migration_that_is_left_out_is_not_there(tmp_path):
    migration = new_file("shop/0002.sql", "DROP TABLE x;")
    workspace.create(tmp_path / "with", SOURCE, [(4, migration)])
    workspace.create(tmp_path / "without", SOURCE, [])
    assert (tmp_path / "with/shop/0002.sql").exists()
    assert not (tmp_path / "without/shop/0002.sql").exists()


def test_a_clash_is_unclear_and_final(tmp_path):
    needs_another = patch("shop/config.env", "LIMIT=2", "LIMIT=3")
    with pytest.raises(Unclear, match="change 7") as problem:
        workspace.create(tmp_path / "a", SOURCE, [(7, needs_another)])
    assert not problem.value.retryable


def test_files_and_patches_cannot_leave_the_folder(tmp_path):
    with pytest.raises(tarfile.FilterError):
        workspace.create(tmp_path / "a", tar_of({"../evil": b"x"}), [])
    with pytest.raises(Unclear):
        workspace.create(tmp_path / "b", SOURCE, [(1, new_file("../evil", "x"))])
    assert not (tmp_path / "evil").exists()
