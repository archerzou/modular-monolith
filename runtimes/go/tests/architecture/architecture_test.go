package architecture_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

const modulePrefix = "github.com/m-jovanovic/modular-monolith/runtimes/go"

var allModules = []string{"users", "catalog", "inventory", "orders", "shipments"}

func goRuntimeRoot(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("unable to resolve test file path")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", ".."))
}

type parsedPkg struct {
	relPkg  string // e.g. "internal/modules/orders/application"
	imports []string
	files   []string
}

func loadAllProductionPackages(t *testing.T, root string) map[string]*parsedPkg {
	t.Helper()
	pkgs := make(map[string]*parsedPkg)
	fset := token.NewFileSet()

	for _, top := range []string{"cmd", "internal"} {
		walkRoot := filepath.Join(root, top)
		err := filepath.WalkDir(walkRoot, func(path string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}

			relDir, err := filepath.Rel(root, filepath.Dir(path))
			if err != nil {
				return err
			}
			relPkg := filepath.ToSlash(relDir)

			f, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
			if err != nil {
				return err
			}

			p, exists := pkgs[relPkg]
			if !exists {
				p = &parsedPkg{relPkg: relPkg}
				pkgs[relPkg] = p
			}
			p.files = append(p.files, path)

			for _, imp := range f.Imports {
				impPath, err := strconv.Unquote(imp.Path.Value)
				if err == nil {
					p.imports = append(p.imports, impPath)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s failed: %v", top, err)
		}
	}
	return pkgs
}

// modulePackageKinds are the only packages a module may contain. Boundaries are package-based:
//
//	internal/modules/<module>             module.go: wiring, endpoint mapping, migrations (only cmd/modular-monolith-api imports it)
//	internal/modules/<module>/contracts   integration events and public read-only APIs (the only package other modules may import)
//	internal/modules/<module>/domain      aggregates, value objects, domain errors and domain events
//	internal/modules/<module>/features    one file per use case: command/query, handler, endpoint, event handlers
//	internal/modules/<module>/database    aggregate persistence, locks, migrations and outbox/inbox SQL
var modulePackageKinds = map[string]bool{"": true, "contracts": true, "domain": true, "features": true, "database": true}

// modulePackage splits "internal/modules/orders/features" into ("orders", "features").
func modulePackage(relPkg string) (module, kind string, ok bool) {
	rest, found := strings.CutPrefix(relPkg, "internal/modules/")
	if !found {
		return "", "", false
	}
	module, kind, _ = strings.Cut(rest, "/")
	return module, kind, true
}

func TestModulesOnlyContainTheirFixedPackages(t *testing.T) {
	root := goRuntimeRoot(t)
	pkgs := loadAllProductionPackages(t, root)

	found := map[string]bool{}
	for relPkg := range pkgs {
		module, kind, ok := modulePackage(relPkg)
		if !ok {
			continue
		}
		found[module] = true
		if !modulePackageKinds[kind] {
			t.Errorf("package '%s' is not allowed: a module only has its root, contracts, domain, features and database packages", relPkg)
		}
	}
	for _, m := range allModules {
		if !found[m] {
			t.Errorf("expected module '%s' under internal/modules", m)
		}
	}
}

func TestModulesOnlyUseOtherModulesThroughTheirContracts(t *testing.T) {
	root := goRuntimeRoot(t)
	pkgs := loadAllProductionPackages(t, root)

	for relPkg, pkg := range pkgs {
		sourceModule, _, isModule := modulePackage(relPkg)
		for _, imp := range pkg.imports {
			targetModule, targetKind, ok := modulePackage(strings.TrimPrefix(imp, modulePrefix+"/"))
			if !ok || !strings.HasPrefix(imp, modulePrefix+"/") {
				continue
			}
			if targetKind == "" && relPkg != "cmd/modular-monolith-api" {
				t.Errorf("composition root violation: '%s' imports module root '%s' (only cmd/modular-monolith-api may)", relPkg, imp)
			}
			if isModule && targetModule != sourceModule && targetKind != "contracts" {
				t.Errorf("module isolation violation: '%s' imports '%s'; other modules may only be used through their contracts package", relPkg, imp)
			}
			if !isModule && targetKind != "" && targetKind != "contracts" {
				t.Errorf("host violation: '%s' imports '%s'; code outside the modules only uses a module's root and contracts", relPkg, imp)
			}
		}
	}
}

func TestLayerDependencies(t *testing.T) {
	root := goRuntimeRoot(t)
	pkgs := loadAllProductionPackages(t, root)

	isModuleKind := func(imp, kind string) bool {
		_, k, ok := modulePackage(strings.TrimPrefix(imp, modulePrefix+"/"))
		return ok && strings.HasPrefix(imp, modulePrefix+"/") && k == kind
	}
	// isCommon reports an import of internal/common ("" for its root package) or one of its sub-packages.
	isCommon := func(imp string, names ...string) bool {
		for _, name := range names {
			pkg := modulePrefix + "/internal/common"
			if name != "" {
				pkg += "/" + name
			}
			if imp == pkg {
				return true
			}
		}
		return false
	}
	// Everything in common except the domain shared kernel does I/O: the root package holds the database,
	// configuration and telemetry; web and auth are the HTTP edge; eventbus, outbox and inbox are messaging.
	isFrameworkOrIO := func(imp string) bool {
		return strings.Contains(imp, "jackc/pgx") || imp == "net/http" ||
			isCommon(imp, "", "web", "auth", "eventbus", "outbox", "inbox")
	}

	for relPkg, pkg := range pkgs {
		_, kind, ok := modulePackage(relPkg)
		if !ok {
			continue
		}
		for _, imp := range pkg.imports {
			switch kind {
			case "domain":
				if isFrameworkOrIO(imp) || isModuleKind(imp, "features") || isModuleKind(imp, "database") ||
					isModuleKind(imp, "contracts") {
					t.Errorf("domain purity violation: '%s' imports '%s'", relPkg, imp)
				}
			case "contracts":
				if isFrameworkOrIO(imp) || isModuleKind(imp, "domain") || isModuleKind(imp, "features") || isModuleKind(imp, "database") {
					t.Errorf("contract purity violation: '%s' imports '%s'", relPkg, imp)
				}
			case "database":
				if isModuleKind(imp, "features") || imp == "net/http" || isCommon(imp, "web", "auth") {
					t.Errorf("database layer violation: '%s' imports '%s' (it must not depend on features or HTTP)", relPkg, imp)
				}
			}
		}
	}
}

// Handlers use concrete types: the module DB, the pool for read queries, and other handlers.
// Interfaces belong in contracts (public module APIs) or in common, never in features or database.
// commonSeams are the only interfaces common may declare. Each one earns its place: it has two or
// more implementations, or a module implements it so common never imports a module.
var commonSeams = map[string]string{
	"internal/common/eventbus.Bus":              "InMemoryBus and RabbitMQBus",
	"internal/common/eventbus.IntegrationEvent": "implemented by every module's contracts events",
	"internal/common/domain.DomainEvent":        "implemented by every module's domain events",
	"internal/common/auth.PermissionService":    "implemented by the Users module",
}

// Interfaces live only in module contracts and in the common seams above. Everything else is concrete.
func TestInterfacesOnlyInContractsOrCommonSeams(t *testing.T) {
	root := goRuntimeRoot(t)
	fset := token.NewFileSet()
	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(path string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return err
			}
			relDir, err := filepath.Rel(root, filepath.Dir(path))
			if err != nil {
				return err
			}
			relPkg := filepath.ToSlash(relDir)
			file, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				return err
			}
			ast.Inspect(file, func(n ast.Node) bool {
				ts, ok := n.(*ast.TypeSpec)
				if !ok {
					return true
				}
				if _, isInterface := ts.Type.(*ast.InterfaceType); !isInterface {
					return true
				}
				if _, kind, isModule := modulePackage(relPkg); isModule && kind == "contracts" {
					return true
				}
				if _, seam := commonSeams[relPkg+"."+ts.Name.Name]; seam {
					return true
				}
				t.Errorf("%s declares interface %s; use the concrete type (interfaces belong in contracts or the listed common seams)", relPkg, ts.Name.Name)
				return true
			})
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

// Every HTTP endpoint and handler lives next to its use case in features, one file per use case.
func TestFeatureFilesPairHandlersWithTheirEndpoints(t *testing.T) {
	root := goRuntimeRoot(t)
	fset := token.NewFileSet()
	for _, mod := range allModules {
		dir := filepath.Join(root, "internal", "modules", mod, "features")
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatalf("read %s: %v", dir, err)
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
				continue
			}
			file, err := parser.ParseFile(fset, filepath.Join(dir, e.Name()), nil, 0)
			if err != nil {
				t.Fatalf("parse %s: %v", e.Name(), err)
			}
			handlers := map[string]bool{}
			for _, d := range file.Decls {
				if gd, ok := d.(*ast.GenDecl); ok {
					for _, spec := range gd.Specs {
						if ts, ok := spec.(*ast.TypeSpec); ok && strings.HasSuffix(ts.Name.Name, "Handler") &&
							!strings.HasSuffix(ts.Name.Name, "EventHandler") {
							handlers[strings.TrimSuffix(ts.Name.Name, "Handler")] = true
						}
					}
				}
			}
			for _, d := range file.Decls {
				fd, ok := d.(*ast.FuncDecl)
				if !ok || fd.Recv != nil || !strings.HasSuffix(fd.Name.Name, "Endpoint") {
					continue
				}
				useCase := strings.TrimSuffix(fd.Name.Name, "Endpoint")
				if !handlers[useCase] && !handlers[strings.Replace(useCase, "Current", "", 1)] {
					t.Errorf("%s/features/%s: endpoint %s has no %sHandler in the same file", mod, e.Name(), fd.Name.Name, useCase)
				}
			}
		}
	}
}

func TestPackageDependencyGraphIsStrictlyAcyclic(t *testing.T) {
	root := goRuntimeRoot(t)
	pkgs := loadAllProductionPackages(t, root)

	const (
		unvisited = 0
		visiting  = 1
		visited   = 2
	)
	state := make(map[string]int, len(pkgs))
	var stack []string

	var dfs func(node string)
	dfs = func(node string) {
		state[node] = visiting
		stack = append(stack, node)

		if pkg, ok := pkgs[node]; ok {
			for _, imp := range pkg.imports {
				if !strings.HasPrefix(imp, modulePrefix+"/") {
					continue
				}
				neighbor := strings.TrimPrefix(imp, modulePrefix+"/")
				switch state[neighbor] {
				case visiting:
					t.Errorf("cyclic dependency detected: %s -> %s", strings.Join(stack, " -> "), neighbor)
				case unvisited:
					dfs(neighbor)
				}
			}
		}

		stack = stack[:len(stack)-1]
		state[node] = visited
	}

	for relPkg := range pkgs {
		if state[relPkg] == unvisited {
			dfs(relPkg)
		}
	}
}

var (
	// Matches FROM <ref>, JOIN <ref>, INSERT INTO <ref>, CREATE [UNIQUE] TABLE [IF NOT EXISTS] <ref>.
	sqlTableClauseRe = regexp.MustCompile(`(?i)\b(?:FROM|JOIN|INSERT\s+INTO|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?)\s+([a-zA-Z_][a-zA-Z0-9_.]*)`)
	// Matches UPDATE <ref> SET (avoiding "FOR UPDATE" and "DO UPDATE SET").
	sqlUpdateTableRe = regexp.MustCompile(`(?i)(?:^|[\s;])UPDATE\s+([a-zA-Z_][a-zA-Z0-9_.]*)\s+SET\b`)
	sqlIndicatorRe   = regexp.MustCompile(`(?i)\b(SELECT|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+SCHEMA|CREATE\s+TABLE)\b`)
)

func TestSQLSchemaPerModuleIsolationAndForUpdateContentionLock(t *testing.T) {
	root := goRuntimeRoot(t)
	fset := token.NewFileSet()

	foundInventoryForUpdate := false

	for _, mod := range allModules {
		ownedSchema := mod
		modDir := filepath.Join(root, "internal", "modules", mod)
		sqlStatementCount := 0

		err := filepath.WalkDir(modDir, func(path string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}

			fileAST, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				return err
			}

			relFile, _ := filepath.Rel(root, path)
			relFile = filepath.ToSlash(relFile)

			ast.Inspect(fileAST, func(n ast.Node) bool {
				lit, ok := n.(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					return true
				}
				val, err := strconv.Unquote(lit.Value)
				if err != nil || !sqlIndicatorRe.MatchString(val) {
					return true
				}

				// SQL lives in database (writes, locks, migrations) and in features (read queries), never in domain or contracts.
				if !strings.Contains(relFile, "/database/") && !strings.Contains(relFile, "/features/") {
					t.Errorf("SQL statement found outside the database and features packages in %s: %q", relFile, val)
				}

				sqlStatementCount++
				if mod == "inventory" &&
					strings.Contains(val, "FROM inventory.stock_items") &&
					strings.Contains(val, "ORDER BY product_id") &&
					strings.Contains(val, "FOR UPDATE") {
					foundInventoryForUpdate = true
				}

				refs := extractSQLTableReferences(val)
				for _, ref := range refs {
					lowerRef := strings.ToLower(ref)
					if strings.HasPrefix(lowerRef, "public.") {
						t.Errorf("forbidden public schema reference '%s' in %s", ref, relFile)
						continue
					}
					dot := strings.IndexByte(lowerRef, '.')
					if dot <= 0 {
						t.Errorf("unqualified SQL table reference '%s' in %s (must prefix '%s.<table>')", ref, relFile, ownedSchema)
						continue
					}
					schemaPrefix := lowerRef[:dot]
					if schemaPrefix != ownedSchema {
						t.Errorf(
							"cross-schema SQL violation in %s: module '%s' referenced '%s' (owned schema is '%s')",
							relFile, mod, ref, ownedSchema,
						)
					}
				}
				return true
			})
			return nil
		})
		if err != nil {
			t.Fatalf("scanning module %s failed: %v", mod, err)
		}
		if sqlStatementCount == 0 {
			t.Fatalf("expected SQL statements in module %s, found 0", mod)
		}
	}

	hasInventory := false
	for _, m := range allModules {
		if m == "inventory" {
			hasInventory = true
		}
	}
	if hasInventory && !foundInventoryForUpdate {
		t.Errorf("expected inventory database to contain deadlock-free 'FROM inventory.stock_items ... ORDER BY product_id FOR UPDATE' lock")
	}
}

func extractSQLTableReferences(sql string) []string {
	var out []string
	for _, m := range sqlTableClauseRe.FindAllStringSubmatch(sql, -1) {
		if len(m) > 1 {
			out = append(out, m[1])
		}
	}
	for _, m := range sqlUpdateTableRe.FindAllStringSubmatch(sql, -1) {
		if len(m) > 1 {
			if !strings.EqualFold(m[1], "SET") {
				out = append(out, m[1])
			}
		}
	}
	return out
}
