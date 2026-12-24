import unittest

from render import APP, GROUP, REGISTRY, render


class StandbyTests(unittest.TestCase):
    def test_image(self):
        for value in ("", "latest", "sha256:" + "0"*64, "sha256:" + "a"*63,
                      "sha256:" + "a"*64 + "/other"):
            with self.assertRaises(ValueError):
                render(value)

    def test_isolation(self):
        digest = "sha256:" + "a"*64
        app = render(digest)
        self.assertEqual(APP, "ca-qos-dev-route-approval")
        self.assertEqual(app["name"], APP)
        props = app["properties"]
        self.assertEqual(props["managedEnvironmentId"], GROUP + "/providers/Microsoft.App/managedEnvironments/cae-qos-dev")
        config = props["configuration"]
        self.assertEqual(config["ingress"], {"external": False, "targetPort": 8080, "allowInsecure": False})
        self.assertNotIn("secrets", config)
        pull = config["registries"][0]["identity"]
        self.assertTrue(pull.endswith("/id-qos-dev-approval-pull"))
        self.assertEqual(list(app["identity"]["userAssignedIdentities"]), [pull])
        container, = props["template"]["containers"]
        self.assertEqual(container["command"], ["node", "standby.mjs"])
        self.assertNotIn("env", container)
        self.assertEqual(container["image"], REGISTRY + "/qos-route-approval@" + digest)
        self.assertEqual(props["template"]["scale"], {"minReplicas": 0, "maxReplicas": 1})


if __name__ == "__main__":
    unittest.main()
