-- Custom SQL migration file, put your code below! --
UPDATE "roles" SET "allow" = "allow" | 140737488355328 WHERE ("flags" & 1) = 1;
