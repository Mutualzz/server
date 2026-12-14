UPDATE "roles"
SET "allow" = "allow" | 15032385536
WHERE "id" = "spaceId"
  AND ("flags" & 1) = 1
  AND ("allow" & 15032385536) <> 15032385536;
