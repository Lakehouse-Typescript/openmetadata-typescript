"""Validate outgoing HTTP requests with OpenMetadata's JSON Schemas and JAX-RS routes.

Install jsonschema>=4.18. Run node scripts/reference.mjs after building.
To refresh from a checkout, run python3 scripts/reference.py --extract /path/to/OpenMetadata
and save stdout as test/fixtures/reference.json.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote

from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource

FIXTURE = Path(__file__).resolve().parents[1] / "test/fixtures/reference.json"
SPEC = "openmetadata-spec/src/main/resources/json/schema/"
SERVICE = "openmetadata-service/src/main/java/org/openmetadata/service/resources/"
SCHEMAS = {
    "api/data/createTable.json": [],
    "api/lineage/addLineage.json": [],
    "api/tests/createTestCaseResult.json": [],
    "type/entityReference.json": [],
    "entity/data/table.json": ["column", "columnName", "constraint", "tableType", "tableConstraint", "dataType"],
    "type/basic.json": ["entityName", "fullyQualifiedEntityName", "markdown", "sqlQuery", "uuid", "timestamp"],
    "type/entityLineage.json": ["entitiesEdge", "lineageDetails", "columnLineage"],
    "tests/basic.json": ["testCaseStatus", "testResultValue"],
}
OPERATIONS = {
    "databases/TableResource.java": ["listTables", "getTableByFQN", "createOrUpdateTable"],
    "lineage/LineageResource.java": ["addLineageEdge"],
    "dqtests/TestCaseResultResource.java": ["addTestCaseResult"],
}
WRITES = {
    "createOrUpdateTable": "api/data/createTable.json",
    "addLineageEdge": "api/lineage/addLineage.json",
    "addTestCaseResult": "api/tests/createTestCaseResult.json",
}


def compact(node):
    """Remove generated documentation and codegen annotations, keeping property names intact."""
    if isinstance(node, list):
        return [compact(item) for item in node]
    if not isinstance(node, dict):
        return node
    result = {}
    for key, value in node.items():
        if key in ("description", "title", "$comment", "@comment", "default", "examples", "existingJavaType") or key.startswith("java"):
            continue
        result[key] = ({k: compact(v) for k, v in value.items()}
                       if key in ("properties", "definitions") else compact(value))
    return result


def extract(read, revision):
    schemas, routes = {}, {}
    for name, definitions in SCHEMAS.items():
        source = json.loads(read(SPEC + name))
        if definitions:
            source = {"$schema": source["$schema"], "definitions": {
                key: source["definitions"][key] for key in definitions}}
        schemas[name] = compact(source)
    for name, operations in OPERATIONS.items():
        java = read(SERVICE + name)
        base = re.search(r'@Path\("([^"]+)"\)', java)[1]
        methods = re.split(r"\n  (?=@(?:GET|POST|PUT|DELETE|PATCH)\b)", java)
        for op in operations:
            method, = [m for m in methods if re.search(r'operationId\s*=\s*"' + op + '"', m)]
            path = re.search(r'@Path\("([^"]+)"\)', method)
            routes[op] = {
                "method": re.match(r"@(\w+)", method)[1],
                "path": base + (path[1] if path else ""),
                "query": re.findall(r'@QueryParam\("([^"]+)"\)', method),
            }
    java = read(SERVICE + "databases/DatabaseUtil.java")
    length_check = java.split("void validateColumnDataLength(", 1)[1].split("\n  }", 1)[0]
    sized = re.findall(r'ColumnDataType\.([A-Z]+)', length_check)
    if not sized:
        raise ValueError("Check DatabaseUtil.validateColumnDataLength")
    return {"source": "https://github.com/open-metadata/OpenMetadata/tree/" + revision,
            "license": "Apache-2.0", "routes": routes, "requiresLength": sized, "schemas": schemas}


def checkout(root):
    revision = subprocess.check_output(["git", "-C", root, "rev-parse", "HEAD"], text=True).strip()
    return extract(lambda path: (Path(root) / path).read_text(encoding="utf8"), revision)


def check_columns(table, sized):
    # TableMapper.validateNewTable also invokes DatabaseUtil for cross-field rules.
    columns = table["columns"]
    names = {col["name"] for col in columns}
    primary = sum(col.get("constraint") == "PRIMARY_KEY" for col in columns)
    if len(names) != len(columns) or primary > 1:
        raise ValueError("Duplicate column or multiple column primary keys")
    for key in table.get("tableConstraints", []):
        if not names.issuperset(key["columns"]) or (primary and key["constraintType"] == "PRIMARY_KEY"):
            raise ValueError(f"Invalid table constraint {key}")
    for col in columns:
        kind = col["dataType"]
        required = "dataLength" if kind in sized else {"ARRAY": "arrayDataType", "STRUCT": "children"}.get(kind)
        if required and required not in col:
            raise ValueError(f"DatabaseUtil requires {required} for {col}")
        if "scale" in col and ("precision" not in col or col["scale"] > col["precision"]):
            raise ValueError(f"Invalid precision and scale for {col}")


def validate(reference, requests):
    # Resolve relative references against the actual repository paths. In particular
    # createTestCaseResult declares an $id missing the /api/ segment of its directory.
    root = "https://open-metadata.org/schema/"
    schemas = {key: {**value, "$id": root + key} for key, value in reference["schemas"].items()}
    registry = Registry().with_resources((s["$id"], Resource.from_contents(s)) for s in schemas.values())
    seen = set()
    for request in requests:
        op = request["operation"]
        route = reference["routes"][op]
        expected = route["path"].replace("{fqn}", request.get("fqn", ""))
        if request["method"] != route["method"] or unquote(request["path"]) != expected:
            raise ValueError(f"Route mismatch for {op}, expected {route}")
        if set(request["query"]) - set(route["query"]):
            raise ValueError(f"Unexpected query keys for {op}")
        seen.add(op)
        if op in WRITES:
            body = request["body"]
            validator = Draft202012Validator(schemas[WRITES[op]], registry=registry, format_checker=FormatChecker())
            validator.validate(body)
            if op == "createOrUpdateTable":
                check_columns(body, reference["requiresLength"])
    missing = set(reference["routes"]) - seen
    if missing:
        raise ValueError(f"Missing operations {missing}")
    print(f"Validated {len(requests)} requests across {len(seen)} operations against {reference['source']}")


if __name__ == "__main__":
    if sys.argv[1:] and sys.argv[1] == "--extract":
        print(json.dumps(checkout(sys.argv[2]), indent=2))
    else:
        upstream = os.getenv("OPENMETADATA_ROOT")
        validate(checkout(upstream) if upstream else json.loads(FIXTURE.read_text()), json.load(sys.stdin))
