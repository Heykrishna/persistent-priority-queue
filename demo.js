require('dotenv').config();

console.log(process.env.DATABASE_URL);

const { PriorityQueue } = require('./module.js');

async function main() {
    const pq = new PriorityQueue(process.env.DATABASE_URL);

    await pq.load();

    await pq.insert(3, { task: "Review PR" });
    await pq.insert(1, { task: "Fix critical bug" });
    await pq.insert(5, { task: "Update docs" });

    const { min, max } = await pq.peek();

    console.log("Most urgent:", min.value.task);
    console.log("Least urgent:", max.value.task);

    const next = await pq.extract_min();

    console.log("Processing:", next.value.task);

    await pq.close();
}

main().catch(console.error);