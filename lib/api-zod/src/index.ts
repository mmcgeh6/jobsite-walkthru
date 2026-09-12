export * from "./generated/api";
export * from "./generated/types";

// `deleteProject` is the first operation carrying BOTH a path parameter and a
// query parameter, and orval names two different things `DeleteProjectParams`:
// the zod schema for the PATH in `generated/api`, and the TypeScript type for
// the QUERY in `generated/types`. Two `export *` over one name is ambiguous and
// the build refuses it (TS2308), which is why this line exists and why it will
// be needed again for the next operation of that shape.
//
// The zod schema wins: handing out runtime validators is what this package is
// for. The query type is not lost, it is `z.infer<typeof
// DeleteProjectQueryParams>`, which is the name the server reads it under.
export { DeleteProjectParams } from "./generated/api";
