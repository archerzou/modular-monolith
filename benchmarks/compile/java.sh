# Java: the executable jar of runtimes/java/Dockerfile (mvn package without tests), then mvn compile for the
# edit loop. Maven's own start-up is part of both, as it is for a developer.
CLEAN_COMMAND="mvn package -Dmaven.test.skip=true"
DEV_COMMAND="mvn compile"
EDIT_FILE="src/main/java/io/modularmonolith/modules/orders/features/PlaceOrder.java"

copy_sources() { cp -R /repo/runtimes/java/pom.xml /repo/runtimes/java/src .; }

# One untimed package build is the reliable way to get every plugin and dependency into the local repository.
fetch_dependencies() { mvn -B -q package -Dmaven.test.skip=true; }

clean_reset() { rm -rf target; }

clean_build() { mvn -B -q -o package -Dmaven.test.skip=true; }

dev_build() { mvn -B -q -o compile; }

edit_snippet() { printf '\nfinal class CompileBenchmarkEdit%s {\n    static final int VALUE = %s;\n\n    private CompileBenchmarkEdit%s() {\n    }\n}\n' "$1" "$1" "$1"; }
