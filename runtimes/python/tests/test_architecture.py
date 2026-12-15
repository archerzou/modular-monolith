from __future__ import annotations

import ast
import re
import unittest
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
APP_DIR = ROOT_DIR / "modular_monolith"
MODULES_DIR = APP_DIR / "modules"

EXPECTED_MODULES: tuple[str, ...] = ("users", "catalog", "inventory", "orders", "shipments")
MODULE_FOLDERS: tuple[str, ...] = ("contracts", "domain", "features", "database")

FORBIDDEN_IN_DOMAIN: frozenset[str] = frozenset(
    {
        "fastapi",
        "starlette",
        "pydantic",
        "psycopg",
        "psycopg_pool",
        "uvicorn",
    }
)
FORBIDDEN_IN_FEATURES: frozenset[str] = frozenset({"psycopg", "psycopg_pool"})
FORBIDDEN_IN_DATABASE: frozenset[str] = frozenset({"fastapi", "starlette", "pydantic", "uvicorn"})

_SQL_STATEMENT_RE = re.compile(
    r"\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+(?:UNIQUE\s+)?(?:SCHEMA|TABLE|INDEX))\b",
    re.IGNORECASE,
)
_SINGLE_QUOTED_RE = re.compile(r"'(?:''|[^'])*'")
_LINE_COMMENT_RE = re.compile(r"--[^\n]*")

# Captures table references in DML, DQL, and DDL statements
_TABLE_REF_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bFROM\s+([a-zA-Z_][a-zA-Z0-9_.]*)", re.IGNORECASE),
    re.compile(r"\bJOIN\s+([a-zA-Z_][a-zA-Z0-9_.]*)", re.IGNORECASE),
    re.compile(r"\bINTO\s+([a-zA-Z_][a-zA-Z0-9_.]*)", re.IGNORECASE),
    re.compile(r"(?<!DO\s)\bUPDATE\s+([a-zA-Z_][a-zA-Z0-9_.]*)", re.IGNORECASE),
    re.compile(r"\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_.]*)", re.IGNORECASE),
    re.compile(
        r"\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[a-zA-Z0-9_]+\s+ON\s+([a-zA-Z_][a-zA-Z0-9_.]*)",
        re.IGNORECASE,
    ),
    re.compile(r"\bREFERENCES\s+([a-zA-Z_][a-zA-Z0-9_.]*)", re.IGNORECASE),
)


def _module_name_for_path(py_file: Path) -> str:
    rel = py_file.relative_to(ROOT_DIR).with_suffix("")
    parts = list(rel.parts)
    if parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def _iter_modular_monolith_py_files() -> list[Path]:
    return sorted(APP_DIR.rglob("*.py"))


def _has_layer(mod_dir: Path, layer: str) -> bool:
    return (mod_dir / f"{layer}.py").is_file() or (mod_dir / layer / "__init__.py").is_file()


def _iter_layer_files(mod_dir: Path, layer: str) -> list[Path]:
    layer_file = mod_dir / f"{layer}.py"
    if layer_file.is_file():
        return [layer_file]
    layer_dir = mod_dir / layer
    if layer_dir.is_dir():
        return sorted(layer_dir.rglob("*.py"))
    return []


def _module_area(module_name: str) -> tuple[str, str] | None:
    """Return (module, area) for a dotted name under modular_monolith.modules; area is 'root' for the module package."""
    parts = module_name.split(".")
    if len(parts) < 3 or parts[:2] != ["modular_monolith", "modules"]:
        return None
    return parts[2], parts[3] if len(parts) > 3 else "root"


def _owner_module(py_file: Path) -> str | None:
    try:
        rel = py_file.relative_to(MODULES_DIR)
    except ValueError:
        return None
    return rel.parts[0] if rel.parts else None


def _extract_imports(py_file: Path) -> list[str]:
    source = py_file.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(py_file))
    current_pkg = _module_name_for_path(py_file.parent / "__init__.py")
    imports: list[str] = []

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level > 0:
                pkg_parts = current_pkg.split(".")
                keep = max(0, len(pkg_parts) - (node.level - 1))
                prefix = ".".join(pkg_parts[:keep])
                base = f"{prefix}.{base}" if base else prefix
            if base:
                imports.append(base)
                for alias in node.names:
                    candidate = f"{base}.{alias.name}"
                    candidate_file = ROOT_DIR.joinpath(*candidate.split(".")).with_suffix(".py")
                    candidate_pkg = ROOT_DIR.joinpath(*candidate.split("."), "__init__.py")
                    if candidate_file.exists() or candidate_pkg.exists():
                        imports.append(candidate)

    return imports


class ArchitectureAndBoundaryTests(unittest.TestCase):
    def test_expected_modules_have_root_contracts_domain_features_and_database(self) -> None:
        for mod in EXPECTED_MODULES:
            mod_dir = MODULES_DIR / mod
            self.assertTrue((mod_dir / "__init__.py").is_file(), f"Missing module root: {mod_dir}/__init__.py")
            for folder in MODULE_FOLDERS:
                self.assertTrue(
                    _has_layer(mod_dir, folder),
                    f"Missing '{folder}/__init__.py' in module '{mod}'",
                )

        allowed = {*MODULE_FOLDERS, "__init__.py", "__pycache__"}
        for mod_dir in sorted(p for p in MODULES_DIR.iterdir() if p.is_dir() and p.name != "__pycache__"):
            unexpected = sorted(p.name for p in mod_dir.iterdir() if p.name not in allowed)
            self.assertEqual(
                [],
                unexpected,
                f"Module '{mod_dir.name}' may only contain __init__.py, contracts/, domain/, features/ and database/",
            )

        if "catalog" in EXPECTED_MODULES:
            self.assertTrue((MODULES_DIR / "catalog" / "contracts" / "catalog_public_api.py").is_file())
        self.assertTrue((APP_DIR / "api" / "main.py").is_file())
        # Common is organized by concern, like .NET's ModularMonolith.Common, not by layer.
        for concern in ("auth", "config", "database", "domain", "inbox", "kernel", "outbox", "telemetry", "web"):
            self.assertTrue((APP_DIR / "common" / f"{concern}.py").is_file(), concern)
        self.assertTrue((APP_DIR / "common" / "event_bus" / "__init__.py").is_file())
        for layer in ("application", "infrastructure", "presentation"):
            self.assertFalse((APP_DIR / "common" / f"{layer}.py").exists(), layer)

    def test_strict_module_isolation_only_allows_other_modules_contracts(self) -> None:
        violations: list[str] = []
        for mod_a in EXPECTED_MODULES:
            for py_file in sorted((MODULES_DIR / mod_a).rglob("*.py")):
                for imp in _extract_imports(py_file):
                    target = _module_area(imp)
                    if target is None or target[0] == mod_a:
                        continue
                    if target[1] != "contracts":
                        violations.append(f"{_module_name_for_path(py_file)} -> {imp}")

        self.assertEqual([], violations, f"Module isolation violations: {violations}")

    def test_host_only_uses_module_roots_and_contracts(self) -> None:
        violations: list[str] = []
        for py_file in _iter_modular_monolith_py_files():
            if _owner_module(py_file) is not None:
                continue
            mod_name = _module_name_for_path(py_file)
            for imp in _extract_imports(py_file):
                target = _module_area(imp)
                if target is None:
                    continue
                if mod_name.startswith("modular_monolith.common") or target[1] not in ("root", "contracts"):
                    violations.append(f"{mod_name} -> {imp}")

        self.assertEqual([], violations, f"Host boundary violations: {violations}")

    def test_domain_is_pure_and_has_zero_outward_dependencies(self) -> None:
        domain_files = [APP_DIR / "common" / "domain.py"]
        for m in EXPECTED_MODULES:
            domain_files.extend(_iter_layer_files(MODULES_DIR / m, "domain"))

        violations: list[str] = []
        for py_file in domain_files:
            owner_mod = _owner_module(py_file)
            for imp in _extract_imports(py_file):
                root_pkg = imp.split(".")[0]
                if root_pkg in FORBIDDEN_IN_DOMAIN:
                    violations.append(f"{_module_name_for_path(py_file)} -> {imp}")
                if imp.startswith("modular_monolith."):
                    allowed_intra = owner_mod is not None and _module_area(imp) == (owner_mod, "domain")
                    if imp != "modular_monolith.common.domain" and not allowed_intra:
                        violations.append(f"{_module_name_for_path(py_file)} -> {imp}")

        self.assertEqual([], violations, f"Domain purity violations: {violations}")

    def test_contracts_have_zero_internal_or_framework_dependencies(self) -> None:
        violations: list[str] = []
        for m in EXPECTED_MODULES:
            for py_file in _iter_layer_files(MODULES_DIR / m, "contracts"):
                for imp in _extract_imports(py_file):
                    root_pkg = imp.split(".")[0]
                    if root_pkg in FORBIDDEN_IN_DOMAIN:
                        violations.append(f"{_module_name_for_path(py_file)} -> {imp}")
                    if imp.startswith("modular_monolith."):
                        allowed_intra = _module_area(imp) == (m, "contracts")
                        shared_kernel = ("modular_monolith.common.domain", "modular_monolith.common.event_bus.events")
                        if imp not in shared_kernel and not allowed_intra:
                            violations.append(f"{_module_name_for_path(py_file)} -> {imp}")

        self.assertEqual([], violations, f"Contracts purity violations: {violations}")

    def test_features_never_import_module_root_host_or_sql_driver(self) -> None:
        violations: list[str] = []
        for m in EXPECTED_MODULES:
            for py_file in _iter_layer_files(MODULES_DIR / m, "features"):
                for imp in _extract_imports(py_file):
                    if imp.split(".")[0] in FORBIDDEN_IN_FEATURES:
                        violations.append(f"{_module_name_for_path(py_file)} -> {imp}")
                    if imp.startswith("modular_monolith.api") or _module_area(imp) == (m, "root"):
                        violations.append(f"{_module_name_for_path(py_file)} -> {imp}")

        self.assertEqual([], violations, f"Features violations: {violations}")

    def test_database_never_imports_features_module_root_http_or_host(self) -> None:
        violations: list[str] = []
        for m in EXPECTED_MODULES:
            for py_file in _iter_layer_files(MODULES_DIR / m, "database"):
                for imp in _extract_imports(py_file):
                    area = _module_area(imp)
                    if (
                        imp.split(".")[0] in FORBIDDEN_IN_DATABASE
                        or imp.startswith("modular_monolith.api")
                        or imp.startswith("modular_monolith.common.web")
                        or (area is not None and area[1] in ("features", "root"))
                    ):
                        violations.append(f"{_module_name_for_path(py_file)} -> {imp}")

        self.assertEqual([], violations, f"Database violations: {violations}")

    def test_no_service_protocols_or_abcs_in_features_or_database(self) -> None:
        # Contracts may declare a Protocol (CatalogPublicApi); module internals use concrete classes.
        violations: list[str] = []
        for m in EXPECTED_MODULES:
            internals = _iter_layer_files(MODULES_DIR / m, "features") + _iter_layer_files(MODULES_DIR / m, "database")
            for py_file in internals:
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
                for node in ast.walk(tree):
                    if not isinstance(node, ast.ClassDef):
                        continue
                    bases = {b.id if isinstance(b, ast.Name) else getattr(b, "attr", "") for b in node.bases}
                    if bases & {"Protocol", "ABC"}:
                        violations.append(f"{_module_name_for_path(py_file)}.{node.name}")

        self.assertEqual([], violations, f"Use concrete classes instead of Protocol/ABC interfaces: {violations}")

    def test_common_protocols_are_only_seams_with_several_implementations(self) -> None:
        # A Protocol in common is warranted only when more than one class implements it.
        allowed = {"modular_monolith.common.event_bus.events.EventBus"}  # InMemoryEventBus + RabbitMqEventBus
        found: list[str] = []
        for py_file in sorted((APP_DIR / "common").rglob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.ClassDef):
                    bases = {b.id if isinstance(b, ast.Name) else getattr(b, "attr", "") for b in node.bases}
                    if bases & {"Protocol", "ABC"}:
                        found.append(f"{_module_name_for_path(py_file)}.{node.name}")
        self.assertEqual([], sorted(set(found) - allowed), f"Single-implementation abstractions in common: {found}")

    def test_modules_have_no_repository_classes_or_application_facades(self) -> None:
        violations: list[str] = []
        for m in EXPECTED_MODULES:
            for py_file in sorted((MODULES_DIR / m).rglob("*.py")):
                if py_file.name.endswith("_repository.py") or py_file.name == "application.py":
                    violations.append(_module_name_for_path(py_file))
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
                for node in ast.walk(tree):
                    if isinstance(node, ast.ClassDef) and node.name.endswith(("Repository", "Application")):
                        violations.append(f"{_module_name_for_path(py_file)}.{node.name}")
        self.assertEqual([], violations, f"Use the module Db class and plain handlers: {violations}")

    def test_only_features_register_http_routes(self) -> None:
        route_re = re.compile(r"@router\.(?:get|post|put|patch|delete)\(")
        violations: list[str] = []
        for m in EXPECTED_MODULES:
            for py_file in sorted((MODULES_DIR / m).rglob("*.py")):
                if _module_area(_module_name_for_path(py_file)) == (m, "features"):
                    continue
                if route_re.search(py_file.read_text(encoding="utf-8")):
                    violations.append(_module_name_for_path(py_file))

        self.assertEqual([], violations, f"HTTP routes belong in features/: {violations}")

    def test_sql_lives_only_in_database_or_features(self) -> None:
        violations: list[str] = []
        for m in EXPECTED_MODULES:
            for py_file in sorted((MODULES_DIR / m).rglob("*.py")):
                if _module_area(_module_name_for_path(py_file))[1] in ("database", "features"):
                    continue
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
                for node in ast.walk(tree):
                    if (
                        isinstance(node, ast.Constant)
                        and isinstance(node.value, str)
                        and _SQL_STATEMENT_RE.search(node.value)
                        and re.search(r"\b(?:FROM|INTO|SET|TABLE)\b", node.value)
                    ):
                        violations.append(f"{_module_name_for_path(py_file)}:{node.lineno}")

        self.assertEqual([], violations, f"SQL must live in database/ or features/: {violations}")

    def test_production_module_dependency_graph_is_strictly_acyclic(self) -> None:
        known_modules = {_module_name_for_path(f): f for f in _iter_modular_monolith_py_files()}
        adjacency: dict[str, set[str]] = {m: set() for m in known_modules}

        for mod_name, py_file in known_modules.items():
            for imp in _extract_imports(py_file):
                if imp in known_modules and imp != mod_name:
                    adjacency[mod_name].add(imp)

        state: dict[str, int] = dict.fromkeys(known_modules, 0)  # 0=unvisited, 1=visiting, 2=visited
        cycles: list[list[str]] = []

        def _dfs(node: str, stack: list[str]) -> None:
            state[node] = 1
            stack.append(node)
            for nxt in sorted(adjacency[node]):
                if state[nxt] == 1:
                    idx = stack.index(nxt)
                    cycles.append([*stack[idx:], nxt])
                elif state[nxt] == 0:
                    _dfs(nxt, stack)
            stack.pop()
            state[node] = 2

        for node in sorted(known_modules):
            if state[node] == 0:
                _dfs(node, [])

        self.assertEqual([], cycles, f"Cyclic dependencies detected: {cycles}")


class SqlSchemaPerModuleTests(unittest.TestCase):
    def test_no_dynamic_fstring_sql_inside_modules(self) -> None:
        violations: list[str] = []
        for mod in EXPECTED_MODULES:
            for py_file in sorted((MODULES_DIR / mod).rglob("*.py")):
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
                for node in ast.walk(tree):
                    if isinstance(node, ast.JoinedStr):
                        literal_text = "".join(
                            part.value
                            for part in node.values
                            if isinstance(part, ast.Constant) and isinstance(part.value, str)
                        )
                        if _SQL_STATEMENT_RE.search(literal_text):
                            violations.append(f"{py_file.name}:{node.lineno}: f-string SQL forbidden")

        self.assertEqual([], violations, f"Dynamic f-string SQL found: {violations}")

    def test_every_module_sql_statement_explicitly_prefixes_owned_schema(self) -> None:
        other_schemas_by_mod = {m: tuple(s for s in EXPECTED_MODULES if s != m) for m in EXPECTED_MODULES}
        violations: list[str] = []

        for owned_schema in EXPECTED_MODULES:
            sql_count = 0
            for py_file in sorted((MODULES_DIR / owned_schema).rglob("*.py")):
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
                for node in ast.walk(tree):
                    if not (isinstance(node, ast.Constant) and isinstance(node.value, str)):
                        continue
                    raw = node.value
                    if not _SQL_STATEMENT_RE.search(raw):
                        continue

                    sql_count += 1
                    cleaned = _LINE_COMMENT_RE.sub("", _SINGLE_QUOTED_RE.sub("''", raw))

                    if re.search(r"\bpublic\.", cleaned, re.IGNORECASE):
                        violations.append(f"{owned_schema}/{py_file.name}:{node.lineno} references 'public.'")

                    for foreign_schema in other_schemas_by_mod[owned_schema]:
                        if re.search(rf"\b{foreign_schema}\.", cleaned, re.IGNORECASE):
                            violations.append(
                                f"{owned_schema}/{py_file.name}:{node.lineno} "
                                f"references foreign schema '{foreign_schema}.'"
                            )

                    schema_match = re.search(
                        r"\bCREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z_][a-zA-Z0-9_]*)",
                        cleaned,
                        re.IGNORECASE,
                    )
                    if schema_match and schema_match.group(1).lower() != owned_schema:
                        violations.append(
                            f"{owned_schema}/{py_file.name}:{node.lineno} "
                            f"creates foreign schema '{schema_match.group(1)}'"
                        )

                    # A row-lock clause has no target table after its UPDATE keyword.
                    cleaned = re.sub(r"\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\s+SKIP\s+LOCKED\b", "", cleaned, flags=re.I)
                    for pattern in _TABLE_REF_PATTERNS:
                        for match in pattern.finditer(cleaned):
                            table_ref = match.group(1)
                            expected_prefix = f"{owned_schema}."
                            if not table_ref.lower().startswith(expected_prefix):
                                violations.append(
                                    f"{owned_schema}/{py_file.name}:{node.lineno} "
                                    f"unqualified or foreign table '{table_ref}'"
                                )

            self.assertGreaterEqual(
                sql_count,
                8,
                f"Expected SQL statements in module '{owned_schema}', found only {sql_count}",
            )

        self.assertEqual([], violations, f"SQL schema-per-module violations: {violations}")

    def test_inventory_stock_reservation_uses_ordered_for_update_lock_and_xmin(self) -> None:
        if "inventory" not in EXPECTED_MODULES:
            return
        inv_infra = "\n".join(
            f.read_text(encoding="utf-8") for f in _iter_layer_files(MODULES_DIR / "inventory", "database")
        )
        self.assertIn("FROM inventory.stock_items", inv_infra)
        self.assertIn("ORDER BY product_id", inv_infra)
        self.assertIn("FOR UPDATE", inv_infra)
        self.assertIn("xmin", inv_infra)


if __name__ == "__main__":
    unittest.main()
