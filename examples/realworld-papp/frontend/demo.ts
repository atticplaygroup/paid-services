import echoPage from "../../echo-server/frontend/index.html?raw"

const root = document.getElementById("root")!
if (location.pathname === "/conduit" || location.pathname.startsWith("/conduit/")) {
  const nav = document.createElement("nav")
  const echo = document.createElement("a")
  echo.href = "/echo"
  echo.textContent = "Echo demo"
  nav.append(echo)
  root.before(nav)
  void import("./app")
} else {
  document.title = "Echo"
  const page = new DOMParser().parseFromString(echoPage, "text/html")
  root.replaceChildren(...page.body.childNodes)
  const conduit = document.createElement("a")
  conduit.href = "/conduit/"
  conduit.textContent = "Conduit demo"
  root.prepend(conduit)
  void import("../../echo-server/frontend/index")
}
