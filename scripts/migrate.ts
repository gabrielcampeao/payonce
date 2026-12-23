import { required } from "../src/config.ts";
import { connect, migrate } from "../src/db.ts";

const db = connect(required("DATABASE_URL"));
await migrate(db);
await db.end();
console.log("database ready");
