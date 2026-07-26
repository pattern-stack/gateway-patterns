"""Resolution test cases, written as a corpus rather than assertions so the
trade-off between missed merges and wrong merges stays visible."""
import sys
sys.path.insert(0, ".")
import resolve

SHOULD_MERGE = [
    ("Holly MacNeish", "Holly McNeish"),
    ("Holly MacNeish", "Macneish, Holly"),
    ("Holly MacNeish", "H. MacNeish"),
    ("Doug McFarlane", "Douglas McFarlane"),
    ("Sarah Connor", "Sara Conner"),
    ("Jose Ramirez", "José Ramírez"),
    ("Bob Whitfield", "Robert Whitfield"),
    ("Kate Lindqvist", "Katherine Lindqvist"),
    ("Chris Jones", "Christina Jones"),
    ("Dr. Priya Raman", "Priya Raman"),
    ("Tom O'Brien", "Thomas OBrien"),
    ("Nils Bergstrom", "Nils Bergström"),
    ("Marcus Bellweather Jr", "Marcus Bellweather"),
]

SHOULD_SEPARATE = [
    ("Holly MacNeish", "Holly Chen"),
    ("John Smith", "Jane Smith"),
    ("Doug McFarlane", "Doug Macfarland"),
    ("Mike Bell", "Mike Bellweather"),
    ("Anna Petrova", "Anna Petrov"),
    ("Jan Kowalski", "Jan Kowalska"),
    ("Peter Okafor", "Peter Okonkwo"),
    ("Grace Lindqvist", "Grace Lindberg"),
]

failures = 0
print("SHOULD MERGE")
for a, b in SHOULD_MERGE:
    r = resolve.match_person(resolve.PersonName(a), resolve.PersonName(b))
    if not r:
        failures += 1
    print(f"  {'ok  ' if r else 'MISS'}  {a:24s} {b:24s} {r or ''}")

print("\nSHOULD STAY SEPARATE")
for a, b in SHOULD_SEPARATE:
    r = resolve.match_person(resolve.PersonName(a), resolve.PersonName(b))
    if r:
        failures += 1
    print(f"  {'ok  ' if not r else 'FUSE'}  {a:24s} {b:24s} {r or ''}")

print(f"\nfailures: {failures}/{len(SHOULD_MERGE) + len(SHOULD_SEPARATE)}")
